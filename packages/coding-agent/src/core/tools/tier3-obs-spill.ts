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

/**
 * TIER_3_BULK_STDOUT operator: when output exceeds 3 KB, retain top 15 + bottom 25 lines
 * and spill full raw text atomically to a per-UID `0700` directory (`0600` file) for grep-only follow-up.
 */
export function spillTier3BulkStdout(rawText: string, options: Tier3BulkSpillOptions = {}): Tier3BulkSpillResult {
	const thresholdBytes = Math.max(
		512,
		Math.trunc(options.thresholdBytes ?? HARNESS_PARETO_DEFAULTS.TIER3_BULK_STDOUT_BYTES),
	);
	const headCount = Math.max(1, Math.trunc(options.headLines ?? HARNESS_PARETO_DEFAULTS.TIER3_HEAD_LINES));
	const tailCount = Math.max(1, Math.trunc(options.tailLines ?? HARNESS_PARETO_DEFAULTS.TIER3_TAIL_LINES));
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
		const clipped = `${normalized.slice(0, Math.floor(thresholdBytes / 2))}\n[TIER_3_BULK_STDOUT: ${originalBytes} bytes; ${locationNote}]\n${normalized.slice(-Math.floor(thresholdBytes / 2))}`;
		return { spilled: true, content: clipped, originalBytes, spillPath, sha256, omittedLines: 0 };
	}

	const head = lines.slice(0, headCount);
	const tail = lines.slice(-tailCount);
	const omittedLines = lines.length - headCount - tailCount;
	const marker = `[TIER_3_BULK_STDOUT: omitted ${omittedLines} lines (${originalBytes} bytes total); ${locationNote}]`;
	return {
		spilled: true,
		content: [...head, marker, ...tail].join("\n"),
		originalBytes,
		spillPath,
		sha256,
		omittedLines,
	};
}
