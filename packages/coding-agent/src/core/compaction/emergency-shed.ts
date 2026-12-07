/**
 * Opt-in single-turn emergency overflow shedder (`OMK_OVERFLOW_EMERGENCY_SHED=1`).
 *
 * When a single turn's outbound messages already exceed the model's `contextWindow`
 * (for example after one or more giant tool outputs), trims the largest `toolResult`
 * text payloads to head + omission marker + tail on the outbound provider request only.
 * Never mutates stored session messages and never breaks assistant toolCall/toolResult pairs.
 */

import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";

export const OVERFLOW_EMERGENCY_SHED_ENV = "OMK_OVERFLOW_EMERGENCY_SHED";
const DEFAULT_TARGET_RATIO = 0.75;
const DEFAULT_HEAD_CHARS = 1024;
const DEFAULT_TAIL_CHARS = 1024;
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKEN_ESTIMATE = 1200;

export interface EmergencyShedOptions {
	readonly targetRatio?: number;
	readonly headChars?: number;
	readonly tailChars?: number;
	readonly env?: NodeJS.ProcessEnv;
}

export interface EmergencyShedResult {
	readonly messages: AgentMessage[];
	readonly shedCount: number;
	readonly savedChars: number;
}

export function isOverflowEmergencyShedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[OVERFLOW_EMERGENCY_SHED_ENV]?.trim() === "1";
}

function estimateContentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as Record<string, unknown>;
		if (item.type === "text" && typeof item.text === "string") {
			chars += item.text.length;
		} else if (item.type === "thinking" && typeof item.thinking === "string") {
			chars += item.thinking.length;
		} else if (item.type === "toolCall") {
			chars += String(item.name ?? "").length + JSON.stringify(item.arguments ?? {}).length;
		} else if (item.type === "image") {
			chars += IMAGE_TOKEN_ESTIMATE * CHARS_PER_TOKEN;
		}
	}
	return chars;
}

function estimateMessagesTokens(messages: readonly AgentMessage[]): number {
	let chars = 0;
	for (const msg of messages) {
		chars += estimateContentChars((msg as { content?: unknown }).content);
	}
	return Math.ceil(chars / CHARS_PER_TOKEN);
}

function collectToolResultText(message: ToolResultMessage): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") parts.push(block.text);
	}
	return parts.join("\n");
}

function trimToolResultMessage(
	message: ToolResultMessage,
	headChars: number,
	tailChars: number,
): { readonly message: ToolResultMessage; readonly savedChars: number } {
	const fullText = collectToolResultText(message);
	const keepChars = headChars + tailChars;
	if (fullText.length <= keepChars + 128) return { message, savedChars: 0 };
	const omitted = fullText.length - keepChars;
	const marker = `\n\n[emergency overflow shed: omitted ${omitted} chars; original retained in session]\n\n`;
	const trimmed = `${fullText.slice(0, headChars)}${marker}${fullText.slice(fullText.length - tailChars)}`;
	const savedChars = Math.max(0, fullText.length - trimmed.length);
	if (savedChars === 0) return { message, savedChars: 0 };
	const nonText = message.content.filter((block) => block.type !== "text");
	return {
		message: { ...message, content: [{ type: "text", text: trimmed }, ...nonText] },
		savedChars,
	};
}

/**
 * Pure non-mutating outbound emergency shedder. Returns the original array reference
 * when disabled or when estimated tokens fit within `contextWindow`.
 */
export function shedOversizedToolResults(
	messages: AgentMessage[],
	contextWindow: number,
	options: EmergencyShedOptions = {},
): EmergencyShedResult {
	const env = options.env ?? process.env;
	if (!isOverflowEmergencyShedEnabled(env) || !Number.isFinite(contextWindow) || contextWindow <= 0) {
		return { messages, shedCount: 0, savedChars: 0 };
	}

	let estimatedTokens = estimateMessagesTokens(messages);
	if (estimatedTokens < contextWindow) {
		return { messages, shedCount: 0, savedChars: 0 };
	}

	const ratio = options.targetRatio ?? DEFAULT_TARGET_RATIO;
	const targetTokens = Math.max(1, Math.floor(contextWindow * Math.min(0.95, Math.max(0.25, ratio))));
	const headChars = Math.max(128, Math.trunc(options.headChars ?? DEFAULT_HEAD_CHARS));
	const tailChars = Math.max(128, Math.trunc(options.tailChars ?? DEFAULT_TAIL_CHARS));

	const candidates: Array<{ readonly index: number; readonly length: number }> = [];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role !== "toolResult") continue;
		const len = collectToolResultText(msg as ToolResultMessage).length;
		if (len > headChars + tailChars + 128) candidates.push({ index: i, length: len });
	}
	if (candidates.length === 0) {
		return { messages, shedCount: 0, savedChars: 0 };
	}

	candidates.sort((a, b) => b.length - a.length || a.index - b.index);
	const out = [...messages];
	let shedCount = 0;
	let savedChars = 0;

	for (const candidate of candidates) {
		if (estimatedTokens <= targetTokens) break;
		const original = out[candidate.index] as ToolResultMessage;
		const result = trimToolResultMessage(original, headChars, tailChars);
		if (result.savedChars === 0) continue;
		out[candidate.index] = result.message;
		shedCount += 1;
		savedChars += result.savedChars;
		estimatedTokens = Math.max(0, estimatedTokens - Math.floor(result.savedChars / CHARS_PER_TOKEN));
	}

	return { messages: shedCount > 0 ? out : messages, shedCount, savedChars };
}
