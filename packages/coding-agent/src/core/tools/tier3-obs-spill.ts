import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_PARETO_DEFAULTS } from "../harness-loop/defaults.ts";

export interface Tier3BulkSpillOptions {
	readonly thresholdBytes?: number;
	readonly headLines?: number;
	readonly tailLines?: number;
	readonly obsDir?: string;
}

export interface Tier3BulkSpillResult {
	readonly spilled: boolean;
	readonly content: string;
	readonly originalBytes: number;
	readonly spillPath?: string;
	readonly sha256?: string;
	readonly omittedLines: number;
}

export function defaultTier3ObsDir(): string {
	const uid = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
	return join(tmpdir(), `omk-obs${uid}`);
}

function ensurePrivateObsDir(obsDir: string): boolean {
	try {
		if (!existsSync(obsDir)) {
			mkdirSync(obsDir, { recursive: true, mode: 0o700 });
		}
		const stats = lstatSync(obsDir);
		if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
		if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return false;
		try {
			chmodSync(obsDir, 0o700);
		} catch {
			// Ignore on filesystems that disallow chmod.
		}
		return true;
	} catch {
		return false;
	}
}

function writePrivateIdempotent(obsDir: string, sha256: string, rawText: string): string | undefined {
	if (!ensurePrivateObsDir(obsDir)) return undefined;
	const target = join(obsDir, `${sha256}.log`);
	if (existsSync(target)) {
		try {
			const stats = lstatSync(target);
			if (!stats.isSymbolicLink() && stats.isFile()) return target;
			return undefined;
		} catch {
			return undefined;
		}
	}
	const tempPath = join(obsDir, `.${sha256}.${process.pid}.tmp`);
	try {
		writeFileSync(tempPath, rawText, { encoding: "utf8", flag: "wx", mode: 0o600 });
		renameSync(tempPath, target);
		return target;
	} catch {
		try {
			unlinkSync(tempPath);
		} catch {
			// Ignore cleanup errors.
		}
		return existsSync(target) ? target : undefined;
	}
}

function finitePosInt(value: number | undefined, fallback: number, min: number): number {
	return value !== undefined && Number.isFinite(value) ? Math.max(min, Math.trunc(value)) : fallback;
}

function clipUtf8Line(line: string, maxBytes: number): string {
	if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
	const keepEach = Math.max(16, Math.floor((maxBytes - 16) / 2));
	const buf = Buffer.from(line, "utf8");
	let headEnd = keepEach;
	while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) headEnd -= 1;
	let tailStart = Math.max(headEnd, buf.length - keepEach);
	while (tailStart < buf.length && (buf[tailStart] & 0xc0) === 0x80) tailStart += 1;
	return `${buf.subarray(0, headEnd).toString("utf8")}...[clipped]...${buf.subarray(tailStart).toString("utf8")}`;
}

/** Build a byte-bounded TIER_3 head+marker+tail summary from already-captured head and tail streams. */
export function formatTier3StreamSummary(params: {
	readonly headText: string;
	readonly tailText: string;
	readonly totalLines: number;
	readonly totalBytes: number;
	readonly spillPath: string | undefined;
	readonly thresholdBytes?: number;
	readonly headLines?: number;
	readonly tailLines?: number;
}): string {
	const thresholdBytes = finitePosInt(params.thresholdBytes, HARNESS_PARETO_DEFAULTS.TIER3_BULK_STDOUT_BYTES, 512);
	const headCount = finitePosInt(params.headLines, HARNESS_PARETO_DEFAULTS.TIER3_HEAD_LINES, 1);
	const tailCount = finitePosInt(params.tailLines, HARNESS_PARETO_DEFAULTS.TIER3_TAIL_LINES, 1);
	const locationNote = params.spillPath
		? `full raw log saved to ${params.spillPath} (query with bash grep)`
		: "raw log spill unavailable";
	const head = params.headText.replace(/\r\n/g, "\n").split("\n").slice(0, headCount);
	const tail = params.tailText.replace(/\r\n/g, "\n").split("\n").slice(-tailCount);
	const omittedLines = Math.max(0, params.totalLines - head.length - tail.length);
	const marker = `[TIER_3_BULK_STDOUT: omitted ${omittedLines} lines (${params.totalBytes} bytes total); ${locationNote}]`;
	const joined = [...head, marker, ...tail].join("\n");
	if (Buffer.byteLength(joined, "utf8") <= thresholdBytes) return joined;
	const perLineBudget = Math.max(
		64,
		Math.floor((thresholdBytes - Buffer.byteLength(marker, "utf8")) / Math.max(1, head.length + tail.length)),
	);
	return [
		...head.map((l) => clipUtf8Line(l, perLineBudget)),
		marker,
		...tail.map((l) => clipUtf8Line(l, perLineBudget)),
	].join("\n");
}

/** Grows both ends in their given ratio while the next whole line still fits. Never returns less than it was given. */
function fillBudget(lines: readonly string[], head: number, tail: number, budgetBytes: number): [number, number] {
	const size = (line: string): number => Buffer.byteLength(line, "utf8") + 1;
	let left = budgetBytes;
	for (const line of [...lines.slice(0, head), ...lines.slice(-tail)]) left -= size(line);
	let [headKept, tailKept] = [head, tail];
	while (headKept + tailKept < lines.length) {
		const growHead = headKept * tail < tailKept * head;
		left -= size(growHead ? lines[headKept] : lines[lines.length - 1 - tailKept]);
		if (left < 0) break;
		if (growHead) headKept++;
		else tailKept++;
	}
	return [headKept, tailKept];
}

/**
 * TIER_3_BULK_STDOUT operator: when output exceeds 3 KB, retain at least the top 15 + bottom 25 lines,
 * more while whole lines fit the budget, and spill full raw text atomically to a per-UID `0700` directory (`0600` file) for grep-only follow-up.
 */
export function spillTier3BulkStdout(rawText: string, options: Tier3BulkSpillOptions = {}): Tier3BulkSpillResult {
	const thresholdBytes = finitePosInt(options.thresholdBytes, HARNESS_PARETO_DEFAULTS.TIER3_BULK_STDOUT_BYTES, 512);
	const headCount = finitePosInt(options.headLines, HARNESS_PARETO_DEFAULTS.TIER3_HEAD_LINES, 1);
	const tailCount = finitePosInt(options.tailLines, HARNESS_PARETO_DEFAULTS.TIER3_TAIL_LINES, 1);
	const originalBytes = Buffer.byteLength(rawText, "utf8");

	if (originalBytes <= thresholdBytes) {
		return { spilled: false, content: rawText, originalBytes, omittedLines: 0 };
	}

	const normalized = rawText.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	const sha256 = createHash("sha256").update(rawText, "utf8").digest("hex");
	const obsDir = options.obsDir ?? defaultTier3ObsDir();
	const spillPath = writePrivateIdempotent(obsDir, sha256, rawText);
	const locationNote = spillPath
		? `full raw log saved to ${spillPath} (query with bash grep)`
		: "raw log spill unavailable";

	if (lines.length <= headCount + tailCount) {
		const half = Math.max(64, Math.floor(thresholdBytes / 2));
		const clipped = `${clipUtf8Line(normalized.slice(0, half), half)}\n[TIER_3_BULK_STDOUT: ${originalBytes} bytes; ${locationNote}]\n${clipUtf8Line(normalized.slice(-half), half)}`;
		return { spilled: true, content: clipped, originalBytes, spillPath, sha256, omittedLines: 0 };
	}

	const markerFor = (omitted: number): string =>
		`[TIER_3_BULK_STDOUT: omitted ${omitted} lines (${originalBytes} bytes total); ${locationNote}]`;
	const [headKept, tailKept] = fillBudget(
		lines,
		headCount,
		tailCount,
		thresholdBytes - Buffer.byteLength(markerFor(lines.length), "utf8"),
	);
	const head = lines.slice(0, headKept);
	const tail = lines.slice(-tailKept);
	const omittedLines = lines.length - headKept - tailKept;
	const marker = markerFor(omittedLines);
	let content = [...head, marker, ...tail].join("\n");
	if (Buffer.byteLength(content, "utf8") > thresholdBytes) {
		const lineBudget = Math.max(
			64,
			Math.floor((thresholdBytes - Buffer.byteLength(marker, "utf8")) / Math.max(1, head.length + tail.length)),
		);
		content = [
			...head.map((l) => clipUtf8Line(l, lineBudget)),
			marker,
			...tail.map((l) => clipUtf8Line(l, lineBudget)),
		].join("\n");
	}
	return {
		spilled: true,
		content,
		originalBytes,
		spillPath,
		sha256,
		omittedLines,
	};
}
