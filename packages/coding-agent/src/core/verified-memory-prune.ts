import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { fsyncDirectorySync } from "./durable-file-directory.ts";
import { parseMemoryRecord } from "./verified-memory-record.ts";
import { createMemorySourceBatch } from "./verified-memory-source.ts";

export interface MemoryPruneResult {
	readonly removedExpired: number;
	readonly removedRevoked: number;
	readonly removedStale: number;
	readonly removedBudgetEvicted?: number;
	readonly preservedUnverified: number;
	readonly kept: number;
}

export interface MemoryPruneContext {
	readonly workspaceRoot: string;
	readonly directory: string;
	readonly filenames: readonly string[];
	readonly nowMs: number;
	readonly maxKeptRecords?: number;
	readonly hasTombstone: (path: string) => boolean;
	readonly readPrivateRecord: (path: string) => unknown;
	readonly readSource?: (
		path: string,
		startLine: number,
		endLine: number,
	) => {
		readonly quote: string;
		readonly contentHash: string;
	};
}

const TRANSIENT_IO_CODES = new Set([
	"EACCES",
	"EAGAIN",
	"EBUSY",
	"EINTR",
	"EIO",
	"EMFILE",
	"ENFILE",
	"ENOTCONN",
	"EPERM",
	"ESTALE",
	"ETIMEDOUT",
	"EWOULDBLOCK",
]);

function readErrorCode(error: unknown): string | undefined {
	if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
	return undefined;
}

export function isTransientMemoryIoError(error: unknown): boolean {
	const code = readErrorCode(error);
	return code !== undefined && TRANSIENT_IO_CODES.has(code);
}

function isConfirmedSourceDriftError(error: unknown): boolean {
	const code = readErrorCode(error);
	if (code === "ENOENT" || code === "ENOTDIR") return true;
	if (
		error instanceof Error &&
		(error.message === "memory source range refused" || error.message === "memory quote size refused")
	) {
		return true;
	}
	return false;
}

/**
 * Reclaim expired, revoked (tombstoned), and confirmed source-drifted memory records on disk
 * while preserving valid records and records that cannot currently be verified due to transient I/O errors.
 */
export function pruneVerifiedMemoryDirectory(ctx: MemoryPruneContext): MemoryPruneResult {
	let removedExpired = 0;
	let removedRevoked = 0;
	let removedStale = 0;
	let preservedUnverified = 0;
	let kept = 0;
	const keptVerified: Array<{ readonly recordPath: string; readonly expiresAt: number }> = [];
	const readSource = ctx.readSource ?? createMemorySourceBatch(ctx.workspaceRoot);

	for (const filename of ctx.filenames) {
		const recordPath = join(ctx.directory, filename);
		const id = filename.slice(0, -5);
		const tombstonePath = join(ctx.directory, `${id}.revoked.json`);

		let revoked: boolean;
		try {
			revoked = ctx.hasTombstone(tombstonePath);
		} catch {
			preservedUnverified += 1;
			kept += 1;
			continue;
		}

		if (revoked) {
			unlinkSync(recordPath);
			unlinkSync(tombstonePath);
			removedRevoked += 1;
			continue;
		}

		let rec: ReturnType<typeof parseMemoryRecord>;
		try {
			rec = parseMemoryRecord(ctx.readPrivateRecord(recordPath));
		} catch {
			preservedUnverified += 1;
			kept += 1;
			continue;
		}

		if (rec.expiresAt <= ctx.nowMs) {
			unlinkSync(recordPath);
			removedExpired += 1;
			continue;
		}

		let confirmedStale = false;
		let unverifiable = false;
		try {
			const src = readSource(rec.path, rec.startLine, rec.endLine);
			if (src.contentHash !== rec.contentHash || src.quote !== rec.quote) confirmedStale = true;
		} catch (error) {
			if (isConfirmedSourceDriftError(error)) confirmedStale = true;
			else unverifiable = true;
		}

		if (confirmedStale) {
			unlinkSync(recordPath);
			removedStale += 1;
		} else {
			if (unverifiable) preservedUnverified += 1;
			else keptVerified.push({ recordPath, expiresAt: rec.expiresAt });
			kept += 1;
		}
	}

	let removedBudgetEvicted = 0;
	if (ctx.maxKeptRecords !== undefined && Number.isSafeInteger(ctx.maxKeptRecords) && ctx.maxKeptRecords >= 0) {
		const excess = kept - ctx.maxKeptRecords;
		if (excess > 0 && keptVerified.length > 0) {
			keptVerified.sort((a, b) => a.expiresAt - b.expiresAt);
			const toEvict = keptVerified.slice(0, Math.min(excess, keptVerified.length));
			for (const item of toEvict) {
				unlinkSync(item.recordPath);
				removedBudgetEvicted += 1;
				kept -= 1;
			}
		}
	}
	if (removedExpired + removedRevoked + removedStale + removedBudgetEvicted > 0) fsyncDirectorySync(ctx.directory);
	return {
		removedExpired,
		removedRevoked,
		removedStale,
		preservedUnverified,
		kept,
		...(ctx.maxKeptRecords !== undefined ? { removedBudgetEvicted } : {}),
	};
}
