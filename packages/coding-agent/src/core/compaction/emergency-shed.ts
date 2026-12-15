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
import { countCodePoints, pruneToolResultByCodePoints } from "../frontier-harness/codepoint-prune.ts";

export const OVERFLOW_EMERGENCY_SHED_ENV = "OMK_OVERFLOW_EMERGENCY_SHED";
export const DEFAULT_HEAD_CHARS = 1024;
export const DEFAULT_TAIL_CHARS = 1024;
const DEFAULT_TARGET_RATIO = 0.75;
const RECENT_TOOL_RESULT_COUNT = 2;
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKEN_ESTIMATE = 1200;

/** 0 = older non-error, 1 = older error, 2 = newest two tool results (last resort). */
export type ShedPriorityTier = 0 | 1 | 2;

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

interface ShedCandidate {
	readonly index: number;
	readonly tier: ShedPriorityTier;
	readonly length: number;
}

export function isOverflowEmergencyShedEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[OVERFLOW_EMERGENCY_SHED_ENV]?.trim() === "1";
}

function estimateWeightedTextUnits(text: string): number {
	let units = 0;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				units += CHARS_PER_TOKEN;
				i += 1;
				continue;
			}
		}
		units += code >= 0x1100 ? CHARS_PER_TOKEN : 1;
	}
	return units;
}

function estimateContentChars(content: unknown): number {
	if (typeof content === "string") return estimateWeightedTextUnits(content);
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as Record<string, unknown>;
		if (item.type === "text" && typeof item.text === "string") {
			chars += estimateWeightedTextUnits(item.text);
		} else if (item.type === "thinking" && typeof item.thinking === "string") {
			chars += estimateWeightedTextUnits(item.thinking);
		} else if (item.type === "toolCall") {
			chars +=
				estimateWeightedTextUnits(String(item.name ?? "")) +
				estimateWeightedTextUnits(JSON.stringify(item.arguments ?? {}));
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

function countToolResultCodePoints(message: ToolResultMessage): number {
	let total = 0;
	for (const block of message.content) {
		if (block.type === "text") total += countCodePoints(block.text);
	}
	return total;
}

function trimToolResultMessage(
	message: ToolResultMessage,
	totalCodePoints: number,
	headChars: number,
	tailChars: number,
): { readonly message: ToolResultMessage; readonly savedChars: number } {
	const keepChars = headChars + tailChars;
	const minCodePoints = keepChars + 128;
	if (totalCodePoints <= minCodePoints) return { message, savedChars: 0 };
	const omitted = totalCodePoints - keepChars;
	const marker = `\n\n[emergency overflow shed: omitted ${omitted} chars; original retained in session]\n\n`;
	const pruned = pruneToolResultByCodePoints(message, {
		minCodePoints,
		headCodePoints: headChars,
		tailCodePoints: tailChars,
		marker,
	});
	if (pruned.message === message || pruned.savedCodePoints === 0) return { message, savedChars: 0 };
	const savedChars = Math.max(
		pruned.savedCodePoints,
		estimateContentChars(message.content) - estimateContentChars(pruned.message.content),
	);
	return { message: pruned.message, savedChars };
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

	const rawRatio = options.targetRatio ?? DEFAULT_TARGET_RATIO;
	const ratio = Number.isFinite(rawRatio) ? rawRatio : DEFAULT_TARGET_RATIO;
	const targetTokens = Math.max(1, Math.floor(contextWindow * Math.min(0.95, Math.max(0.25, ratio))));
	const rawHead = options.headChars ?? DEFAULT_HEAD_CHARS;
	const rawTail = options.tailChars ?? DEFAULT_TAIL_CHARS;
	const headChars = Number.isFinite(rawHead) ? Math.max(128, Math.trunc(rawHead)) : DEFAULT_HEAD_CHARS;
	const tailChars = Number.isFinite(rawTail) ? Math.max(128, Math.trunc(rawTail)) : DEFAULT_TAIL_CHARS;
	const minCodePoints = headChars + tailChars + 128;

	const toolResultIndices: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		if (messages[i].role === "toolResult") toolResultIndices.push(i);
	}
	const recentIndices = new Set(
		toolResultIndices.slice(Math.max(0, toolResultIndices.length - RECENT_TOOL_RESULT_COUNT)),
	);

	const candidates: ShedCandidate[] = [];
	for (const index of toolResultIndices) {
		const msg = messages[index] as ToolResultMessage;
		const length = countToolResultCodePoints(msg);
		if (length <= minCodePoints) continue;
		const tier: ShedPriorityTier = recentIndices.has(index) ? 2 : msg.isError ? 1 : 0;
		candidates.push({ index, tier, length });
	}
	if (candidates.length === 0) {
		return { messages, shedCount: 0, savedChars: 0 };
	}

	candidates.sort((a, b) => a.tier - b.tier || b.length - a.length || a.index - b.index);
	const out = [...messages];
	let shedCount = 0;
	let savedChars = 0;

	for (const candidate of candidates) {
		if (estimatedTokens <= targetTokens) break;
		const original = out[candidate.index] as ToolResultMessage;
		const beforeUnits = estimateContentChars(original.content);
		const result = trimToolResultMessage(original, candidate.length, headChars, tailChars);
		if (result.savedChars === 0) continue;
		out[candidate.index] = result.message;
		shedCount += 1;
		savedChars += result.savedChars;
		const savedUnits = Math.max(result.savedChars, beforeUnits - estimateContentChars(result.message.content));
		estimatedTokens = Math.max(0, estimatedTokens - Math.floor(savedUnits / CHARS_PER_TOKEN));
	}

	return { messages: shedCount > 0 ? out : messages, shedCount, savedChars };
}
