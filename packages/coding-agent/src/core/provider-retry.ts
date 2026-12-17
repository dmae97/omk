import type { AgentMessage } from "omk-agent-core";
import type { AssistantMessage } from "omk-ai";
import { isContextOverflow } from "omk-ai";
import { MAX_TIMER_DELAY_MS } from "../utils/sleep.ts";
import { isTransientCredentialFailureMessage } from "./credential-resolution-failure.ts";
import { classifyAssistantError } from "./provider-error-classification.ts";
import {
	isContentSafetyStopMessage,
	isQuotaExhaustionMessage,
	isTransientProviderErrorMessage,
} from "./provider-resilience.ts";
import { requestAdmissionFailure } from "./request-admission-policy.ts";

/**
 * Pure retry/failover decisions for agent-turn provider errors.
 * Context overflow is never retryable here — compaction owns that path.
 * Quota exhaustion is retryable so the failover chain can save the turn.
 */
/**
 * Empty streamed completion — stop=stop but zero usable output (no text,
 * thinking, or toolCall). Live signature of relay first-token timeouts
 * killing long silent thinking turns.
 * These are transport failures wearing a success shape.
 */
export function isEmptyStreamedCompletion(message: AssistantMessage): boolean {
	if (message.stopReason !== "stop") return false;
	const content: unknown = message.content;
	if (!Array.isArray(content)) {
		return typeof content === "string" ? content.trim().length === 0 : true;
	}
	return content.every((block) => {
		const t = (block as { type?: string } | null)?.type;
		if (t !== "text") return false; // thinking/toolCall/image = real output
		return !String((block as { text?: string }).text ?? "").trim();
	});
}

export function isRetryableAssistantError(message: AssistantMessage, contextWindow: number): boolean {
	if (requestAdmissionFailure(message.errorMessage)) return false;
	// An empty streamed completion is a dead stream, not an answer — retry it
	// regardless of its success-shaped stopReason (bounded by maxRetries).
	if (isEmptyStreamedCompletion(message)) return true;
	if (message.stopReason !== "error" || !message.errorMessage) return false;
	if (isContextOverflow(message, contextWindow)) return false;
	if (isQuotaExhaustionMessage(message.errorMessage)) return true;
	// No request left this process: another session held the credential store or its refresh.
	if (isTransientCredentialFailureMessage(message.errorMessage)) return true;
	if (message.providerError || message.providerErrorCode) {
		const classified = classifyAssistantError(message);
		if (classified.kind === "quota_exhausted" || classified.kind === "refusal") return true;
		if (classified.basis === "status" || classified.basis === "provider_code") {
			return classified.retryable;
		}
	}
	return isTransientProviderErrorMessage(message.errorMessage);
}

/**
 * Next attempt number within the retry budget, or undefined when retry is
 * disabled or the budget is exhausted. The caller's completed-attempt count
 * stays unchanged when undefined is returned.
 */
export function retryBudgetForAssistantError(message: AssistantMessage, configuredMaxRetries: number): number {
	// `!(x > 0)` also catches a count that converts to NaN, which `attempt > maxRetries` never exhausts.
	if (!(configuredMaxRetries > 0)) return 0;
	return isContentSafetyStopMessage(message.errorMessage) ? Math.min(1, configuredMaxRetries) : configuredMaxRetries;
}

export function nextRetryAttempt(input: {
	readonly enabled: boolean;
	readonly completedAttempts: number;
	readonly maxRetries: number;
}): number | undefined {
	if (!input.enabled) return undefined;
	const attempt = input.completedAttempts + 1;
	return attempt > input.maxRetries ? undefined : attempt;
}

const DEFAULT_RETRY_BASE_DELAY_MS = 2000;

/**
 * Same-model retry backs off exponentially; a failed-over retry starts fast. The delay stops at
 * the timer limit, because a Node timer fires a longer delay after 1 ms and a late attempt then
 * retried at once. The base converts as the old arithmetic did; `+Infinity` takes the cap, and a
 * base that converts to NaN or a negative number uses the 2 s default; a NaN attempt yields the
 * cap. `omk-ai`'s `retryAssistantCall` applies the same rule to summarization retries.
 */
export function computeRetryDelayMs(baseDelayMs: number, attempt: number, failoverOccurred: boolean): number {
	const requested = Number(baseDelayMs);
	// `>= 0` is false for NaN; +Infinity passes and takes the cap.
	const base = requested >= 0 ? Math.min(requested, MAX_TIMER_DELAY_MS) : DEFAULT_RETRY_BASE_DELAY_MS;
	if (failoverOccurred) return Math.min(400, base);
	if (base === 0) return 0;
	const delay = base * 2 ** (attempt - 1);
	return delay <= MAX_TIMER_DELAY_MS ? delay : MAX_TIMER_DELAY_MS;
}

/**
 * Bounded symmetric jitter around `computeRetryDelayMs` to prevent thundering-herd retry bursts
 * across concurrent sessions or subagents while preserving `[0, MAX_TIMER_DELAY_MS]` timer bounds.
 */
export function computeJitteredRetryDelayMs(
	baseDelayMs: number,
	attempt: number,
	failoverOccurred: boolean,
	random: () => number = Math.random,
	jitterRatio = 0.2,
): number {
	const deterministic = computeRetryDelayMs(baseDelayMs, attempt, failoverOccurred);
	if (deterministic === 0) return 0;
	const ratio = Number.isFinite(jitterRatio) ? Math.min(0.5, Math.max(0, jitterRatio)) : 0.2;
	if (ratio === 0) return deterministic;
	const sample = Number(random());
	const unit = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
	const jittered = Math.round(deterministic * (1 + (2 * unit - 1) * ratio));
	return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, jittered));
}

/**
 * Errors that justify an immediate model switch instead of a same-model retry:
 * safety-stop false positives and billing/quota exhaustion. Both mean the
 * current model cannot finish this turn.
 */
export function isFailoverTriggerError(errorMessage: string | undefined): boolean {
	if (requestAdmissionFailure(errorMessage)) return false;
	return isContentSafetyStopMessage(errorMessage) || isQuotaExhaustionMessage(errorMessage);
}

/** Bookkeeping key for the per-turn refused/failed model set. */
export function failoverModelKey(provider: string, id: string): string {
	return `${provider}/${id}`;
}

/**
 * Strip the trailing failed assistant turn before auto-retry or overflow compaction.
 * When a stream fails after emitting partial `toolCall` blocks, `closeRunOnTerminalStop`
 * appends synthetic `toolResult` messages for those calls; strip them together with the
 * failed assistant message so retries never resend orphaned partial-call turns.
 */
export function stripTrailingFailedAssistantTurn(messages: readonly AgentMessage[]): AgentMessage[] {
	if (messages.length === 0) return [...messages];
	let idx = messages.length - 1;
	const trailingResultIds: string[] = [];
	while (idx >= 0 && messages[idx]?.role === "toolResult") {
		const toolCallId = (messages[idx] as { toolCallId?: unknown }).toolCallId;
		if (typeof toolCallId !== "string") return [...messages];
		trailingResultIds.push(toolCallId);
		idx -= 1;
	}
	const candidate = idx >= 0 ? messages[idx] : undefined;
	if (!candidate || candidate.role !== "assistant") return [...messages];
	if (trailingResultIds.length === 0) return messages.slice(0, idx);

	const assistant = candidate as AssistantMessage;
	if (assistant.stopReason !== "error" && assistant.stopReason !== "aborted") return [...messages];
	const callIds = new Set<string>();
	for (const block of Array.isArray(assistant.content) ? assistant.content : []) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") {
			const id = (block as { id?: unknown }).id;
			if (typeof id === "string") callIds.add(id);
		}
	}
	if (callIds.size === 0 || !trailingResultIds.every((id) => callIds.has(id))) {
		return [...messages];
	}
	return messages.slice(0, idx);
}
