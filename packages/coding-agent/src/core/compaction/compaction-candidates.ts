/**
 * Spec 116 C2 & C3: default-off compaction prompt state sections and pre-cut user message retention.
 *
 * - C2 (`OMK_COMPACT_STATE_SECTIONS=1`): adds `## Tests & Errors` and `## Repository State`
 *   headings to summarization prompts and uses head+tail truncation so trailing stack traces
 *   survive serialization into the summarizer.
 * - C3 (`OMK_COMPACT_KEEP_USER_MESSAGES=1`): retains recent user messages from before the
 *   compaction cut point verbatim (newest first, up to 4000 estimated tokens, deduped against
 *   kept-tail messages) directly before the compaction summary.
 */

import type { AgentMessage } from "omk-agent-core";

export const COMPACT_STATE_SECTIONS_ENV = "OMK_COMPACT_STATE_SECTIONS";
export const COMPACT_KEEP_USER_MESSAGES_ENV = "OMK_COMPACT_KEEP_USER_MESSAGES";
export const COMPACT_KEEP_USER_TOKEN_BUDGET = 4000;

export function isCompactionStateSectionsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[COMPACT_STATE_SECTIONS_ENV]?.trim() === "1";
}

export function isCompactionKeepUserMessagesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[COMPACT_KEEP_USER_MESSAGES_ENV]?.trim() === "1";
}

const INITIAL_STATE_SECTIONS = `
## Tests & Errors
- [Last failing command, exact error text, or verified passing check]

## Repository State
- [Current branch, modified/uncommitted files, or "(none)"]`;

const UPDATE_STATE_SECTIONS = `
## Tests & Errors
- [Update with latest failing command, exact error text, or passing check]

## Repository State
- [Update with current branch and uncommitted/modified files]`;

const ANCHOR = "\n\nKeep each section concise.";

/** Append Spec 116 C2 state sections before the closing instruction when enabled. */
export function applyCompactionStateSections(
	basePrompt: string,
	isUpdate: boolean,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (!isCompactionStateSectionsEnabled(env)) return basePrompt;
	const addition = isUpdate ? UPDATE_STATE_SECTIONS : INITIAL_STATE_SECTIONS;
	const idx = basePrompt.lastIndexOf(ANCHOR);
	if (idx === -1) return `${basePrompt}\n${addition}`;
	return `${basePrompt.slice(0, idx)}\n${addition}${basePrompt.slice(idx)}`;
}

function trimSurrogateSafe(text: string, end: number): string {
	let cut = Math.max(0, Math.min(text.length, end));
	if (cut > 0 && cut < text.length) {
		const code = text.charCodeAt(cut - 1);
		if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
	}
	return text.slice(0, cut);
}

function sliceTailSurrogateSafe(text: string, len: number): string {
	let start = Math.max(0, text.length - Math.max(0, len));
	if (start > 0 && start < text.length) {
		const code = text.charCodeAt(start);
		if (code >= 0xdc00 && code <= 0xdfff) start += 1;
	}
	return text.slice(start);
}

/**
 * Truncate tool output for summarization.
 * Flag off keeps head-only truncation (byte-identical to baseline).
 * Flag on (C2) preserves head (45%) + tail (55%) so trailing compiler/test errors survive.
 */
export function truncateToolResultForSummary(
	text: string,
	maxChars: number,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
	const limit = Math.floor(maxChars);
	if (text.length <= limit) return text;
	if (!isCompactionStateSectionsEnabled(env)) {
		const truncatedChars = text.length - limit;
		return `${text.slice(0, limit)}\n\n[... ${truncatedChars} more characters truncated]`;
	}
	const roughMarkerLen = `\n\n[... ${text.length} middle characters omitted ...]\n\n`.length;
	const avail = limit - roughMarkerLen;
	if (avail < 2) return trimSurrogateSafe(text, limit);
	const headChars = Math.floor(avail * 0.45);
	const tailChars = Math.max(1, avail - headChars);
	const head = trimSurrogateSafe(text, headChars);
	const tail = sliceTailSurrogateSafe(text, tailChars);
	const omitted = Math.max(0, text.length - head.length - tail.length);
	const result = `${head}\n\n[... ${omitted} middle characters omitted ...]\n\n${tail}`;
	return result.length < text.length ? result : trimSurrogateSafe(text, limit);
}

function extractUserMessageText(message: AgentMessage): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content.trim();
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("")
		.trim();
}

function estimateUserTokens(text: string): number {
	return Math.max(1, Math.ceil(text.length / 4));
}

export interface SessionMessageEntryLike {
	readonly type: string;
	readonly id: string;
	readonly message?: AgentMessage;
}

/**
 * Spec 116 C3: select recent user messages before the compaction cut point, newest first,
 * within `tokenBudget`, deduplicated against user messages already in the kept tail.
 */
export function selectKeptUserMessagesBeforeCut(
	path: readonly SessionMessageEntryLike[],
	compactionIdx: number,
	firstKeptEntryId: string,
	tokenBudget = COMPACT_KEEP_USER_TOKEN_BUDGET,
): AgentMessage[] {
	if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) return [];
	let firstKeptIdx = path.findIndex((entry, idx) => idx < compactionIdx && entry.id === firstKeptEntryId);
	if (firstKeptIdx < 0) firstKeptIdx = compactionIdx;

	const seenInKept = new Set<string>();
	for (let i = firstKeptIdx; i < path.length; i++) {
		const entry = path[i];
		if (entry.type === "message" && entry.message?.role === "user") {
			const text = extractUserMessageText(entry.message);
			if (text) seenInKept.add(text);
		}
	}

	const pickedNewestFirst: AgentMessage[] = [];
	let usedTokens = 0;
	for (let i = firstKeptIdx - 1; i >= 0; i--) {
		const entry = path[i];
		if (entry.type !== "message" || !entry.message || entry.message.role !== "user") continue;
		const text = extractUserMessageText(entry.message);
		if (!text || seenInKept.has(text)) continue;
		const tokens = estimateUserTokens(text);
		if (usedTokens + tokens > tokenBudget) continue;
		seenInKept.add(text);
		usedTokens += tokens;
		pickedNewestFirst.push(entry.message);
	}

	pickedNewestFirst.reverse();
	return pickedNewestFirst;
}
