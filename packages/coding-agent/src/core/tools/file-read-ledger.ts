/**
 * Spec 115: `OMK_WRITE_STALE_GUARD` session-scoped file read ledger and stale-write check.
 *
 * Tracks the full-file SHA-256 of files read, edited, or written during a session (LRU cap 1000).
 * In `shadow` mode, logs `write_stale_guard` records with `pathHash` only and allows the write.
 * In `enforce` (`1`) mode, refuses whole-file overwrites of unread or externally modified files.
 */

import { hash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { appendRunLog, RUN_LOG_DIR_ENV } from "../run-log.ts";
import { editParentSessionId, editPathHash, editSessionId } from "./edit-match-observe.ts";
import { canonicalizeForWrite } from "./workspace-write-guard.ts";

export const WRITE_STALE_GUARD_ENV = "OMK_WRITE_STALE_GUARD";
export const WRITE_STALE_GUARD_RUN_LOG = "write-stale-guard";
export const FILE_READ_LEDGER_CAP = 1000;

export type WriteStaleGuardMode = "off" | "shadow" | "enforce";
export type WriteStaleReason = "not_read" | "changed_on_disk";

export interface FileReadRecord {
	readonly sha256: string;
	readonly size: number;
}

type GuardCtx = { sessionManager?: { getSessionId?: () => string } };

const seqBySession = new Map<string | null, number>();

function nextSeq(sessionId: string | null): number {
	const seq = (seqBySession.get(sessionId) ?? 0) + 1;
	seqBySession.delete(sessionId);
	seqBySession.set(sessionId, seq);
	while (seqBySession.size > FILE_READ_LEDGER_CAP) {
		const oldest = seqBySession.keys().next().value as string | null;
		seqBySession.delete(oldest);
	}
	return seq;
}

export function resolveWriteStaleGuardMode(env: NodeJS.ProcessEnv = process.env): WriteStaleGuardMode {
	const raw = env[WRITE_STALE_GUARD_ENV]?.trim().toLowerCase();
	if (raw === "1" || raw === "enforce") return "enforce";
	if (raw === "shadow") return "shadow";
	return "off";
}

export function sha256Bytes(data: Buffer | string): { readonly sha256: string; readonly size: number } {
	const buf = typeof data === "string" ? Buffer.from(data, "utf-8") : data;
	return { sha256: hash("sha256", buf), size: buf.byteLength };
}

/** Session-owned LRU ledger of canonical file paths to their last known SHA-256 digest. */
export class FileReadLedger {
	private readonly cap: number;
	private readonly entries = new Map<string, FileReadRecord>();

	constructor(cap = FILE_READ_LEDGER_CAP) {
		this.cap = cap;
	}

	get size(): number {
		return this.entries.size;
	}

	clear(): void {
		this.entries.clear();
	}

	get(absolutePath: string): FileReadRecord | undefined {
		const key = canonicalizeForWrite(absolutePath);
		const existing = this.entries.get(key);
		if (!existing) return undefined;
		this.entries.delete(key);
		this.entries.set(key, existing);
		return existing;
	}

	recordBytes(absolutePath: string, data: Buffer | string): FileReadRecord {
		const key = canonicalizeForWrite(absolutePath);
		const record = sha256Bytes(data);
		this.entries.delete(key);
		this.entries.set(key, record);
		while (this.entries.size > this.cap) {
			const oldest = this.entries.keys().next().value as string;
			this.entries.delete(oldest);
		}
		return record;
	}

	async recordDiskFile(absolutePath: string): Promise<FileReadRecord | undefined> {
		try {
			const bytes = await readFile(absolutePath);
			return this.recordBytes(absolutePath, bytes);
		} catch {
			return undefined;
		}
	}
}

function logGuardEvent(
	mode: Exclude<WriteStaleGuardMode, "off">,
	reason: WriteStaleReason,
	absolutePath: string,
	ctx: GuardCtx | undefined,
	env: NodeJS.ProcessEnv,
): void {
	if (!env[RUN_LOG_DIR_ENV]?.trim()) return;
	try {
		const sessionId = editSessionId(ctx);
		appendRunLog(
			WRITE_STALE_GUARD_RUN_LOG,
			{
				event: "write_stale_guard",
				mode,
				reason,
				sessionId,
				parentSessionId: editParentSessionId(env),
				seq: nextSeq(sessionId),
				pathHash: editPathHash(absolutePath),
			},
			{ env },
		);
	} catch {
		// Observation must never fail or alter the tool outcome.
	}
}

function refusalMessage(displayPath: string, reason: WriteStaleReason): string {
	if (reason === "not_read") {
		return `Refusing to overwrite ${displayPath}: it exists and was not read in this session. Read the file first, then write (or use edit).`;
	}
	return `Refusing to overwrite ${displayPath}: it changed on disk since you last read it. Read the file first, then write.`;
}

/**
 * Inspect an existing non-empty target file before `write` overwrites it.
 * New files and empty existing files are always allowed without prior reads.
 */
export async function checkWriteStaleGuard(
	ledger: FileReadLedger,
	absolutePath: string,
	displayPath: string,
	ctx?: GuardCtx,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const mode = resolveWriteStaleGuardMode(env);
	if (mode === "off") return;

	let stats: Awaited<ReturnType<typeof stat>>;
	try {
		stats = await stat(absolutePath);
	} catch {
		// ENOENT or unreadable path is handled by the write path itself; new files are allowed.
		return;
	}
	if (!stats.isFile() || stats.size === 0) return;

	const currentBytes = await readFile(absolutePath);
	const currentSha = hash("sha256", currentBytes);
	const recorded = ledger.get(absolutePath);

	let reason: WriteStaleReason | undefined;
	if (!recorded) reason = "not_read";
	else if (recorded.sha256 !== currentSha) reason = "changed_on_disk";
	if (!reason) return;

	logGuardEvent(mode, reason, absolutePath, ctx, env);
	if (mode === "enforce") {
		throw new Error(refusalMessage(displayPath, reason));
	}
}
