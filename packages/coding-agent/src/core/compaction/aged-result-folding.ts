import { type AgentMessage, tokenEstimateLength } from "omk-agent-core";
import type { Api, Model, ToolResultMessage } from "omk-ai";
import { HARNESS_PARETO_DEFAULTS } from "../harness-loop/defaults.ts";
import { LONG_CACHE_TTL_MS, SHORT_CACHE_TTL_MS } from "../next-suggestion.ts";
import { bindsThinkingToPrefix, carriesSignedThinking } from "../stale-thinking-recovery.ts";
import { estimateTokens } from "./compaction.ts";
import { toolResultPlaceholder } from "./tool-result-placeholder.ts";

const MIN_REQUESTS = HARNESS_PARETO_DEFAULTS.AGED_RESULT_MIN_REQUESTS;
const MIN_SAVED_TOKENS = HARNESS_PARETO_DEFAULTS.AGED_RESULT_MIN_SAVED_TOKENS;
/** What one placeholder costs, near enough. */
const PLACEHOLDER_TOKENS = 24;
/** Cached reads that one rewritten token is worth where the price list is silent: (1.25 - 0.1) / 0.1. */
const DEFAULT_REWRITE_READS = 11.5;
/** Only what the model can get back: a subagent report or an answer from the user would be gone for good. */
const REPEATABLE_TOOLS: ReadonlySet<string> = new Set(["read", "bash", "grep", "find", "ls"]);
/** The model is told to keep following these, so their text has to stay. */
const INSTRUCTION_FILE = /\b(?:SKILL|AGENTS|CLAUDE|GEMINI)\.md\b/i;

export interface AgedResultFoldOptions {
	readonly model?: Partial<Pick<Model<Api>, "api" | "id" | "cost">>;
	/** Results the last compaction kept, and how many requests have carried them since. */
	readonly keptTail?: { readonly toolCallIds: ReadonlySet<string>; readonly requestsSince: number };
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: number;
}

interface SentRequest {
	/** How many leading messages it carried. */
	readonly length: number;
	readonly at: number;
}

interface AgedResult {
	readonly index: number;
	readonly message: ToolResultMessage;
	/** Requests that have carried the text so far. */
	readonly carried: number;
	readonly saved: number;
}

/**
 * Stops sending old tool results, but only when that is cheaper than carrying them.
 *
 * A provider bills an unchanged prompt prefix at about a tenth of the input price. Taking a result out of
 * the middle bills everything behind it in full once more, so doing it whenever a result looks stale costs
 * more than it saves. This waits until carrying the old results has cost as much as that one rewrite, then
 * takes out the batch with the best balance. Once the provider cache has expired the whole prompt is billed
 * again anyway, so everything old goes at once.
 *
 * On models that bind thinking to its prefix a rewrite also loses the thinking behind it, so there it has to
 * be free and has to remove a lot.
 *
 * Each result is sent in full first, and a placeholder never changes once it was sent.
 */
export class AgedResultFolder {
	private readonly placeholders = new Map<string, ToolResultMessage>();

	project(messages: AgentMessage[], options: AgedResultFoldOptions = {}): AgentMessage[] {
		const { keptTail } = options;
		const projected = messages.slice();
		const folded = new Set<string>();
		const aged: AgedResult[] = [];
		let requests = 0;
		let lastRequest: SentRequest | undefined;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message.role === "assistant") {
				// The newest answer marks where the previous request ended.
				lastRequest ??= { length: index, at: message.timestamp };
				requests += 1;
			}
			if (message.role !== "toolResult" || message.isError || !REPEATABLE_TOOLS.has(message.toolName)) continue;
			const { toolCallId } = message;
			const carried = keptTail?.toolCallIds.has(toolCallId) ? Math.min(requests, keptTail.requestsSince) : requests;
			if (carried < MIN_REQUESTS) continue;
			const placeholder = this.placeholders.get(toolCallId);
			if (placeholder !== undefined) {
				projected[index] = placeholder;
				folded.add(toolCallId);
				continue;
			}
			const saved = textTokens(message) - PLACEHOLDER_TOKENS;
			if (saved >= MIN_SAVED_TOKENS) aged.push({ index, message, carried, saved });
		}
		// Gone after a compaction, or recent again after going back in the session tree.
		for (const toolCallId of this.placeholders.keys()) {
			if (!folded.has(toolCallId)) this.placeholders.delete(toolCallId);
		}

		if (aged.length > 0 && lastRequest !== undefined) {
			for (const { index, message } of due(withoutInstructions(aged, messages), projected, lastRequest, options)) {
				const placeholder = toolResultPlaceholder(message).message;
				this.placeholders.set(message.toolCallId, placeholder);
				projected[index] = placeholder;
			}
		}
		return this.placeholders.size > 0 ? projected : messages;
	}
}

/** The old results that this request should stop carrying. */
function due(
	aged: readonly AgedResult[],
	messages: readonly AgentMessage[],
	lastRequest: SentRequest,
	options: AgedResultFoldOptions,
): readonly AgedResult[] {
	const ttl = options.env?.OMK_CACHE_RETENTION === "long" ? LONG_CACHE_TTL_MS : SHORT_CACHE_TTL_MS;
	const expired = (options.now ?? Date.now()) - lastRequest.at > ttl;
	if (bindsThinkingToPrefix(options.model) && carriesSignedThinking(messages)) {
		const removed = aged.reduce((sum, result) => sum + result.saved, 0);
		return expired && removed >= HARNESS_PARETO_DEFAULTS.AGED_RESULT_MIN_TOKENS_FOR_THINKING ? aged : [];
	}
	if (expired) return aged;
	return paidOff(aged, messages.slice(0, lastRequest.length), rewriteReads(options.model?.cost));
}

/** The newest results, up to the one where rent already paid exceeds the price of the rewrite the most. */
function paidOff(aged: readonly AgedResult[], sent: readonly AgentMessage[], readsPerRewrite: number): AgedResult[] {
	let rent = 0;
	let behind = 0;
	let removed = 0;
	let cursor = sent.length;
	let count = 0;
	let bestBalance = 0;
	for (const [position, result] of aged.entries()) {
		rent += result.saved * (result.carried - MIN_REQUESTS + 1);
		removed += result.saved;
		while (cursor > result.index) behind += estimateTokens(sent[--cursor]);
		const balance = rent - readsPerRewrite * Math.max(0, behind - removed);
		if (balance < bestBalance) continue;
		bestBalance = balance;
		count = position + 1;
	}
	return aged.slice(0, count);
}

function rewriteReads(cost: Partial<Model<Api>["cost"]> | undefined): number {
	const read = cost?.cacheRead ?? 0;
	// A catalog leaves the write price out when the provider bills writes as ordinary input.
	const write = cost?.cacheWrite || cost?.input || 0;
	return read > 0 && write > read ? (write - read) / read : DEFAULT_REWRITE_READS;
}

function withoutInstructions(aged: readonly AgedResult[], messages: readonly AgentMessage[]): AgedResult[] {
	const foldable = new Map(aged.map((result) => [result.message.toolCallId, result]));
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || !foldable.has(block.id)) continue;
			if (INSTRUCTION_FILE.test(JSON.stringify(block.arguments))) foldable.delete(block.id);
		}
	}
	return [...foldable.values()];
}

function textTokens(message: ToolResultMessage): number {
	const length = message.content.reduce(
		(sum, block) => sum + (block.type === "text" ? tokenEstimateLength(block.text) : 0),
		0,
	);
	return length / 4;
}
