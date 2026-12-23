import type { AgentMessage } from "omk-agent-core";
import { isSentToModel } from "../messages.ts";
import { stripTrailingFailedAssistantTurn } from "../provider-retry.ts";
import { estimateTextTokens } from "../text-token-estimate.ts";
import { estimateTokens } from "./compaction.ts";

function estimateMessageTokensConservative(message: AgentMessage): number {
	if (!isSentToModel(message)) return 0;
	const base = estimateTokens(message);
	const rec = message as unknown as Record<string, unknown>;
	let cjkAware = 0;
	if (typeof rec.content === "string") {
		cjkAware = estimateTextTokens(rec.content).tokens;
	} else if (Array.isArray(rec.content)) {
		for (const block of rec.content) {
			if (!block || typeof block !== "object") continue;
			const item = block as Record<string, unknown>;
			if (item.type === "text" && typeof item.text === "string") cjkAware += estimateTextTokens(item.text).tokens;
			else if (item.type === "thinking" && typeof item.thinking === "string") {
				cjkAware += estimateTextTokens(item.thinking).tokens;
			} else if (item.type === "toolCall") {
				cjkAware += estimateTextTokens(`${String(item.name ?? "")}${JSON.stringify(item.arguments ?? {})}`).tokens;
			}
		}
	} else if (typeof rec.summary === "string") {
		cjkAware = estimateTextTokens(rec.summary).tokens;
	} else if (typeof rec.command === "string" || typeof rec.output === "string") {
		cjkAware = estimateTextTokens(`${String(rec.command ?? "")}${String(rec.output ?? "")}`).tokens;
	}
	return Math.max(base, cjkAware);
}

/**
 * Why replaying an overflowed request cannot succeed, or undefined when it can.
 *
 * Compaction cuts at turn boundaries and never inside a turn's tool results, so
 * a single oversized turn survives every pass. Summing surviving messages (plus
 * optional system/tool prompt overhead) blocks retries only when the surviving
 * payload genuinely exceeds `contextWindow`.
 */
export function overflowRetryBlocked(
	messages: readonly AgentMessage[],
	contextWindow: number,
	overheadTokens = 0,
): string | undefined {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;

	const last = messages[messages.length - 1];
	const retryMessages =
		last?.role === "assistant" && (last as { stopReason?: unknown }).stopReason === "stop"
			? messages
			: stripTrailingFailedAssistantTurn(messages);
	let tokens = Number.isFinite(overheadTokens) && overheadTokens > 0 ? Math.ceil(overheadTokens) : 0;
	for (const message of retryMessages) tokens += estimateMessageTokensConservative(message);
	if (tokens < contextWindow) return undefined;

	return (
		`Compaction could not fit the context: still ~${tokens.toLocaleString()} tokens against a ` +
		`${contextWindow.toLocaleString()}-token window. The newest turn alone exceeds the window, so retrying ` +
		`cannot help — shorten the latest input or switch to a larger-context model.`
	);
}
