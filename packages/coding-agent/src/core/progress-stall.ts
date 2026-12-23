import { detectIdenticalLoop, type LoopDetection, type LoopRecord } from "./identical-loop.ts";
import { isReadOnlyCommand } from "./shell-read-only.ts";

/** Calibrated on R7 omk trajectories (B_bal): early steers on regex-chess-r2, low pass FP. */
export const PROGRESS_STALL_WINDOW = 32;
export const PROGRESS_STALL_SIMILARITY = 0.65;
export const PROGRESS_STALL_SIMILAR_NEED = 6;
export const PROGRESS_STALL_NO_PROGRESS_AFTER = 12;
export const PROGRESS_STALL_STEER_EVERY = 12;
/** Steer message switches to save/verify when remaining budget fraction is below this. */
export const PROGRESS_STALL_LOW_BUDGET_FRACTION = 0.2;

const FILE_MUTATING_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
const BASH_LIKE_TOOLS: ReadonlySet<string> = new Set(["bash", "shell"]);
const TOKEN_RE = /[\p{L}_][\p{L}\p{M}_]*|\d+/gu;
const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/g;
const TMP_PATH_RE = /\/tmp\/[^\s:'"(),;[\]{}]+/g;
const HEX_ADDR_RE = /\b0x[0-9a-f]+\b/g;
const LINE_COL_RE = /:\d+(?::\d+)?/g;
const STANDALONE_NUM_RE = /\b\d+\b/g;

export interface StallRecord extends LoopRecord {
	/** Set after a successful edit/write tool_result. */
	readonly fileMutated?: boolean;
	/** Truncated error text from a failing tool_result, when present. */
	readonly errorSummary?: string;
	/** False while the tool call is still in-flight (before tool_result settles). */
	readonly settled?: boolean;
}

export interface ProgressStallPolicy {
	readonly windowSize?: number;
	readonly similarityThreshold?: number;
	readonly similarNeed?: number;
	readonly noProgressAfter?: number;
	readonly warnAfter?: number;
	readonly stopAfter?: number;
}

export type ProgressStallDetection =
	| LoopDetection
	| {
			readonly kind: "steer";
			readonly toolName: string;
			readonly similarCount: number;
			readonly noProgressCalls: number;
	  };

export function isFileMutatingTool(toolName: string): boolean {
	return FILE_MUTATING_TOOLS.has(toolName);
}

export function isBashLikeTool(toolName: string): boolean {
	return BASH_LIKE_TOOLS.has(toolName);
}

/** Collapse whitespace, mask numbers / quoted strings / deep path tails for near-dup compare. */
export function normalizeBashCommand(command: string): string {
	let text = command.trim().replace(/\s+/g, " ");
	text = text.replace(/'([^'\\]|\\.)*'|"([^"\\]|\\.)*"/g, "STR");
	text = text.replace(/\b\d+\b/g, "N");
	text = text.replace(/(\/[\w.-]+){3,}/g, "/PATH");
	return text.slice(0, 400);
}

export function nearDuplicateSignature(record: LoopRecord): string {
	if (isBashLikeTool(record.toolName) && record.args && typeof record.args === "object") {
		const command = (record.args as { command?: unknown }).command;
		if (typeof command === "string") return `${record.toolName}:${normalizeBashCommand(command)}`;
	}
	if (isFileMutatingTool(record.toolName) && record.args && typeof record.args === "object") {
		const path = String((record.args as { path?: unknown }).path ?? "");
		return `${record.toolName}:${path.replace(/(\/[\w.-]+){2,}/g, "/PATH")}`;
	}
	return `${record.toolName}:${stableJson(record.args)}`.slice(0, 220);
}

export function tokenSet(text: string): ReadonlySet<string> {
	const out = new Set<string>();
	TOKEN_RE.lastIndex = 0;
	for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
		if (!/^[a-z_]$/.test(match[0])) out.add(match[0]);
	}
	return out;
}

export function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
	if (left === right || (left.size === 0 && right.size === 0)) return 1;
	if (left.size === 0 || right.size === 0) return 0;
	let intersection = 0;
	for (const token of left) {
		if (right.has(token)) intersection += 1;
	}
	return intersection / (left.size + right.size - intersection);
}

export function signatureSimilarity(left: string, right: string): number {
	if (left === right) return 1;
	return jaccardSimilarity(tokenSet(left), tokenSet(right));
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
	return `{${entries.map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`).join(",")}}`;
}

/** Normalize volatile error details (timestamps, hex, /tmp paths, line:col, numbers) for recurrence checks. */
export function normalizeErrorSummary(text: string): string {
	return text
		.toLowerCase()
		.replace(ISO_TIMESTAMP_RE, "<ts>")
		.replace(TMP_PATH_RE, "/tmp")
		.replace(HEX_ADDR_RE, "0x")
		.replace(LINE_COL_RE, ":n")
		.replace(STANDALONE_NUM_RE, "n")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 200);
}

/** Prior `noProgressAfter` calls before `latestIndex` show no successful edit/write or repeat one error 3+ times. */
function hasNoProgress(records: readonly StallRecord[], latestIndex: number, noProgressAfter: number): boolean {
	if (latestIndex < noProgressAfter) return false;
	const start = latestIndex - noProgressAfter;
	let fileMutations = 0;
	const errorCounts = new Map<string, number>();
	for (let index = start; index < latestIndex; index += 1) {
		const record = records[index];
		if (!record) continue;
		if (record.fileMutated) fileMutations += 1;
		if (record.errorSummary) {
			const normalized = normalizeErrorSummary(record.errorSummary);
			if (normalized) errorCounts.set(normalized, (errorCounts.get(normalized) ?? 0) + 1);
		}
	}
	if (fileMutations === 0) return true;
	for (const count of errorCounts.values()) {
		if (count >= 3) return true;
	}
	return false;
}

/** A bash call that is an attempt at something: distinct reads and searches are exploration instead. */
function isAttempt(record: StallRecord | undefined): record is StallRecord {
	if (!record || !isBashLikeTool(record.toolName)) return false;
	const command = (record.args as { command?: unknown } | null | undefined)?.command;
	return typeof command !== "string" || !isReadOnlyCommand(command);
}

function countSimilarBash(
	records: readonly StallRecord[],
	latestIndex: number,
	windowSize: number,
	similarityThreshold: number,
): number {
	const latest = records[latestIndex];
	if (!isAttempt(latest)) return 0;
	const latestSig = nearDuplicateSignature(latest);
	const start = Math.max(0, latestIndex - windowSize + 1);
	let count = 0;
	for (let index = start; index <= latestIndex; index += 1) {
		const record = records[index];
		if (!isAttempt(record)) continue;
		if (signatureSimilarity(nearDuplicateSignature(record), latestSig) >= similarityThreshold) count += 1;
	}
	return count;
}

function detectRecurringToolErrorStall(
	records: readonly StallRecord[],
	latestIndex: number,
	windowSize: number,
): ProgressStallDetection | undefined {
	const latest = records[latestIndex];
	if (!latest) return undefined;
	const start = Math.max(0, latestIndex - windowSize + 1);
	let normalizedTarget = latest.errorSummary ? normalizeErrorSummary(latest.errorSummary) : "";
	if (!normalizedTarget) {
		for (let i = latestIndex - 1; i >= start; i -= 1) {
			const rec = records[i];
			if (!rec) continue;
			if (rec.fileMutated) return undefined;
			if (rec.toolName === latest.toolName) {
				if (rec.errorSummary) {
					normalizedTarget = normalizeErrorSummary(rec.errorSummary);
					break;
				}
				// An intervening settled success of the same tool breaks any older error streak.
				if (rec.settled !== false) return undefined;
			}
		}
	}
	if (!normalizedTarget) return undefined;
	let matches = 0;
	for (let i = latestIndex; i >= start; i -= 1) {
		const rec = records[i];
		if (!rec) continue;
		if (rec.fileMutated) break;
		if (rec.toolName === latest.toolName) {
			if (rec.errorSummary) {
				if (normalizeErrorSummary(rec.errorSummary) === normalizedTarget) matches += 1;
			} else if (i < latestIndex && rec.settled !== false) {
				break;
			}
		}
	}
	if (matches < 3) return undefined;
	return { kind: "steer", toolName: latest.toolName, similarCount: matches, noProgressCalls: matches };
}

/**
 * Exact consecutive identical calls still warn/stop. Near-duplicate bash calls
 * without recent successful edit/write progress, or repeated failing non-bash calls
 * with the same normalized error, yield a steer (never a block).
 */
export function detectProgressStall(
	records: readonly StallRecord[],
	policy: ProgressStallPolicy = {},
): ProgressStallDetection | undefined {
	const warnAfter = policy.warnAfter ?? 3;
	const stopAfter = policy.stopAfter ?? 6;
	const exact = detectIdenticalLoop(records, { warnAfter, stopAfter });
	if (exact) return exact;

	const windowSize = policy.windowSize ?? PROGRESS_STALL_WINDOW;
	const similarityThreshold = policy.similarityThreshold ?? PROGRESS_STALL_SIMILARITY;
	const similarNeed = policy.similarNeed ?? PROGRESS_STALL_SIMILAR_NEED;
	const noProgressAfter = policy.noProgressAfter ?? PROGRESS_STALL_NO_PROGRESS_AFTER;
	if (records.length === 0) return undefined;
	const latestIndex = records.length - 1;
	const latest = records[latestIndex];
	if (!latest) return undefined;
	if (!isBashLikeTool(latest.toolName)) {
		return detectRecurringToolErrorStall(records, latestIndex, windowSize);
	}
	const similarCount = countSimilarBash(records, latestIndex, windowSize, similarityThreshold);
	if (similarCount < similarNeed) return undefined;
	if (!hasNoProgress(records, latestIndex, noProgressAfter)) return undefined;
	return {
		kind: "steer",
		toolName: latest.toolName,
		similarCount,
		noProgressCalls: noProgressAfter,
	};
}

/** Keep only the last `windowSize` records (ring buffer). Mutates `records`. */
export function trimStallRecords(records: StallRecord[], windowSize: number = PROGRESS_STALL_WINDOW): void {
	if (records.length > windowSize) records.splice(0, records.length - windowSize);
}
