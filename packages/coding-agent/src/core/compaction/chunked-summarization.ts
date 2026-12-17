/**
 * Budget-bounded hierarchical (rolling chunked) compaction summarization.
 *
 * When serialized messages fit inside the summarizer's input budget, runs a
 * single LLM call (identical to baseline). When oversized, partitions messages
 * into bounded chunks and folds them sequentially through `<previous-summary>`
 * so compaction stays semantic instead of overflowing into a deterministic dump.
 */

import type { StreamFn } from "omk-agent-core";
import type { Api, Message, Model, RetryCallbacks, RetryPolicy, SimpleStreamOptions } from "omk-ai";
import { estimateTextTokens } from "../text-token-estimate.ts";
import { completeSummarization } from "./summary-completion.ts";
import { summaryTextOrThrow } from "./summary-response.ts";
import { SUMMARIZATION_SYSTEM_PROMPT, serializeConversation } from "./utils.ts";

/** Target fraction of the summarizer model's context window reserved for serialized input. */
export const SUMMARY_INPUT_CONTEXT_FRACTION = 0.6;
/** Hard upper bound on sequential summarization chunks to prevent runaway call counts. */
export const MAX_SUMMARY_CHUNKS = 8;

/** Compute a conservative token budget for the `<conversation>` body of one summarization call. */
export function computeSummaryInputTokenBudget(
	contextWindow: number,
	maxOutputTokens: number,
	promptOverheadTokens: number,
): number {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return Number.POSITIVE_INFINITY;
	const windowShare = Math.floor(contextWindow * SUMMARY_INPUT_CONTEXT_FRACTION);
	const outputReserve =
		Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
			? Math.min(maxOutputTokens, Math.floor(contextWindow * 0.25))
			: 0;
	const overhead = Math.max(0, Math.ceil(promptOverheadTokens));
	return Math.max(256, windowShare - outputReserve - overhead);
}

function countTokens(text: string): number {
	return text.length === 0 ? 0 : estimateTextTokens(text).tokens;
}

/** Bound a single serialized chunk to fit within `maxChunkTokens` using head+tail preservation. */
export function boundSerializedChunkText(text: string, maxChunkTokens: number): string {
	if (!Number.isFinite(maxChunkTokens)) return text;
	const estimated = countTokens(text);
	if (estimated <= maxChunkTokens) return text;
	const charsPerToken = Math.max(0.25, Math.min(4, text.length / Math.max(1, estimated)));
	const markerBudget = 84;
	const rawTarget = Math.floor(maxChunkTokens * charsPerToken * 0.9) - markerBudget;
	const targetChars = Math.max(48, rawTarget);
	if (text.length <= targetChars) return text;
	const headChars = Math.floor(targetChars * 0.6);
	const tailChars = Math.max(0, targetChars - headChars);
	const omitted = text.length - headChars - tailChars;
	return `${text.slice(0, headChars)}\n\n[... ${omitted} middle characters omitted to fit summarizer budget ...]\n\n${text.slice(text.length - tailChars)}`;
}

/** Partition serialized LLM messages into bounded chunks capped at `maxChunks`. */
export function planConversationSummaryChunks(
	messages: Message[],
	maxChunkTokens: number,
	maxChunks = MAX_SUMMARY_CHUNKS,
): string[] {
	if (messages.length === 0) return [""];
	const fullText = serializeConversation(messages);
	if (!Number.isFinite(maxChunkTokens) || countTokens(fullText) <= maxChunkTokens) {
		return [fullText];
	}
	if (messages.length === 1 || maxChunks <= 1) {
		return [boundSerializedChunkText(fullText, maxChunkTokens)];
	}

	const serializedItems: string[] = [];
	for (const message of messages) {
		const serialized = serializeConversation([message]);
		if (serialized) serializedItems.push(serialized);
	}
	if (serializedItems.length === 0) return [""];

	const rawChunks: string[] = [];
	let currentParts: string[] = [];
	let currentTokens = 0;

	for (const rawItem of serializedItems) {
		const item = boundSerializedChunkText(rawItem, maxChunkTokens);
		const itemTokens = countTokens(item);
		if (currentParts.length > 0 && currentTokens + itemTokens + 2 > maxChunkTokens) {
			rawChunks.push(currentParts.join("\n\n"));
			currentParts = [item];
			currentTokens = itemTokens;
		} else {
			currentParts.push(item);
			currentTokens += itemTokens + (currentParts.length > 1 ? 2 : 0);
		}
	}
	if (currentParts.length > 0) rawChunks.push(currentParts.join("\n\n"));

	const safeMaxChunks = Math.max(1, Math.floor(maxChunks));
	if (rawChunks.length <= safeMaxChunks) return rawChunks;

	const merged: string[] = [];
	for (let bucket = 0; bucket < safeMaxChunks; bucket++) {
		const start = Math.floor((bucket * rawChunks.length) / safeMaxChunks);
		const end = Math.floor(((bucket + 1) * rawChunks.length) / safeMaxChunks);
		if (end <= start) continue;
		const slice = rawChunks.slice(start, end);
		const perItemBudget = Math.max(64, Math.floor(maxChunkTokens / slice.length));
		const boundedItems = slice.map((part) => boundSerializedChunkText(part, perItemBudget));
		merged.push(boundSerializedChunkText(boundedItems.join("\n\n"), maxChunkTokens));
	}
	return merged.length > 0 ? merged : [boundSerializedChunkText(fullText, maxChunkTokens)];
}

export interface ChunkedSummarizationParams {
	readonly llmMessages: Message[];
	readonly model: Model<Api>;
	readonly maxTokens: number;
	readonly initialPrompt: string;
	readonly updatePrompt: string;
	readonly previousSummary?: string;
	readonly completionOptions: SimpleStreamOptions;
	readonly streamFn?: StreamFn;
	readonly retry?: RetryPolicy;
	readonly callbacks?: RetryCallbacks;
	readonly failureLabel: string;
	readonly maxChunks?: number;
}

/**
 * Summarize `llmMessages` in one call when within budget or across bounded
 * rolling chunks when oversized.
 */
export async function summarizeConversationChunked(params: ChunkedSummarizationParams): Promise<string> {
	const {
		llmMessages,
		model,
		maxTokens,
		initialPrompt,
		updatePrompt,
		previousSummary,
		completionOptions,
		streamFn,
		retry,
		callbacks,
		failureLabel,
		maxChunks = MAX_SUMMARY_CHUNKS,
	} = params;

	const basePromptTokens =
		countTokens(SUMMARIZATION_SYSTEM_PROMPT) + Math.max(countTokens(initialPrompt), countTokens(updatePrompt)) + 64;
	const initialOverhead = basePromptTokens + (previousSummary ? countTokens(previousSummary) : 0);
	const maxChunkTokens = computeSummaryInputTokenBudget(model.contextWindow, maxTokens, initialOverhead);
	const chunks = planConversationSummaryChunks(llmMessages, maxChunkTokens, maxChunks);

	let runningSummary = previousSummary;
	for (let i = 0; i < chunks.length; i++) {
		if (completionOptions.signal?.aborted) {
			throw new Error(`${failureLabel}: aborted`);
		}
		const iterOverhead = basePromptTokens + (runningSummary ? countTokens(runningSummary) : 0);
		const iterBudget = computeSummaryInputTokenBudget(model.contextWindow, maxTokens, iterOverhead);
		const chunk = boundSerializedChunkText(chunks[i], iterBudget);
		const basePrompt = runningSummary ? updatePrompt : initialPrompt;
		let promptText = `<conversation>\n${chunk}\n</conversation>\n\n`;
		if (runningSummary) {
			promptText += `<previous-summary>\n${runningSummary}\n</previous-summary>\n\n`;
		}
		promptText += basePrompt;

		const response = await completeSummarization(
			model,
			{
				systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
				messages: [
					{ role: "user" as const, content: [{ type: "text" as const, text: promptText }], timestamp: Date.now() },
				],
			},
			completionOptions,
			streamFn,
			retry,
			callbacks,
		);
		runningSummary = summaryTextOrThrow(response, failureLabel);
	}

	return runningSummary ?? "";
}
