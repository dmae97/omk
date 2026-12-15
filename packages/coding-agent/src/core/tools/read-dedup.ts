import { sha256Bytes } from "./file-read-ledger.ts";
import { canonicalizeForWrite } from "./workspace-write-guard.ts";

export const READ_DEDUP_ENV = "OMK_READ_DEDUP";
export const READ_DEDUP_MIN_BYTES = 1024;
export const READ_DEDUP_CAP = 512;

export interface ReadDedupSessionLike {
	readonly getSessionId?: () => string;
	readonly getBranch?: () => readonly { readonly type?: string; readonly id?: string }[];
}

export interface ReadDedupInput {
	readonly absolutePath: string;
	readonly displayPath: string;
	readonly fileBytes: Buffer;
	readonly outputText: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly truncated: boolean;
	readonly toolCallId?: string;
	readonly session?: ReadDedupSessionLike;
}

export type ReadDedupDecision =
	| { readonly kind: "miss" }
	| { readonly kind: "stub"; readonly text: string; readonly savedBytes: number; readonly sha256Prefix: string }
	| { readonly kind: "reprint" };

interface ReadDedupEntry {
	readonly sha256: string;
	readonly bytes: number;
	toolCallId?: string;
	stubbedOnce: boolean;
}

export function isReadDedupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[READ_DEDUP_ENV]?.trim() === "1";
}

function resolveSessionId(session: ReadDedupSessionLike | undefined): string {
	try {
		return session?.getSessionId?.() ?? "";
	} catch {
		return "";
	}
}

function resolveCompactionEpoch(session: ReadDedupSessionLike | undefined): string {
	try {
		const branch = session?.getBranch?.();
		if (!branch) return "";
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type === "compaction") return entry.id ?? "";
		}
		return "";
	} catch {
		return "";
	}
}

export class ReadDedupCache {
	private readonly cap: number;
	private readonly minBytes: number;
	private readonly entries = new Map<string, ReadDedupEntry>();

	constructor(cap = READ_DEDUP_CAP, minBytes = READ_DEDUP_MIN_BYTES) {
		this.cap = Number.isFinite(cap) ? Math.max(0, Math.trunc(cap)) : READ_DEDUP_CAP;
		this.minBytes = Number.isFinite(minBytes) ? Math.max(0, Math.trunc(minBytes)) : READ_DEDUP_MIN_BYTES;
	}

	get size(): number {
		return this.entries.size;
	}

	clear(): void {
		this.entries.clear();
	}

	/** Drop entries whose originating read result was evicted from outbound context. */
	invalidateByToolCallIds(toolCallIds: ReadonlySet<string>): number {
		if (toolCallIds.size === 0 || this.entries.size === 0) return 0;
		let removed = 0;
		for (const [key, entry] of this.entries) {
			if (entry.toolCallId !== undefined && toolCallIds.has(entry.toolCallId)) {
				this.entries.delete(key);
				removed += 1;
			}
		}
		return removed;
	}

	private touch(key: string, entry: ReadDedupEntry): void {
		this.entries.delete(key);
		if (this.cap === 0) return;
		this.entries.set(key, entry);
		while (this.entries.size > this.cap) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	evaluate(input: ReadDedupInput): ReadDedupDecision {
		const outputBytes = Buffer.byteLength(input.outputText, "utf-8");
		if (outputBytes < this.minBytes) return { kind: "miss" };

		const sessionId = resolveSessionId(input.session);
		const compactionEpoch = resolveCompactionEpoch(input.session);
		const canonicalPath = canonicalizeForWrite(input.absolutePath);
		const key = `${sessionId}\0${compactionEpoch}\0${canonicalPath}\0${input.startLine}\0${input.endLine}\0${input.truncated ? "t" : "f"}`;
		const { sha256 } = sha256Bytes(input.fileBytes);

		const existing = this.entries.get(key);
		if (!existing || existing.sha256 !== sha256) {
			this.touch(key, { sha256, bytes: outputBytes, toolCallId: input.toolCallId, stubbedOnce: false });
			return { kind: "miss" };
		}

		if (existing.stubbedOnce) {
			existing.stubbedOnce = false;
			existing.toolCallId = input.toolCallId;
			this.touch(key, existing);
			return { kind: "reprint" };
		}

		const sha256Prefix = sha256.slice(0, 12);
		const text = `[Unchanged since prior read in this session: ${input.displayPath} lines ${input.startLine}-${input.endLine} (${outputBytes} bytes, sha256 ${sha256Prefix}). Content already in context; call read again with the same range if you need it reprinted.]`;
		const stubBytes = Buffer.byteLength(text, "utf-8");
		if (stubBytes >= outputBytes) {
			return { kind: "miss" };
		}
		existing.stubbedOnce = true;
		this.touch(key, existing);
		const savedBytes = outputBytes - stubBytes;
		return { kind: "stub", text, savedBytes, sha256Prefix };
	}
}

const sessionCaches = new WeakMap<object, ReadDedupCache>();

export function getSessionReadDedupCache(
	session: ReadDedupSessionLike | undefined,
	fallback: ReadDedupCache,
): ReadDedupCache {
	if (!session) return fallback;
	let cache = sessionCaches.get(session);
	if (!cache) {
		cache = new ReadDedupCache();
		sessionCaches.set(session, cache);
	}
	return cache;
}

export function invalidateSessionReadDedupByToolCallIds(
	session: ReadDedupSessionLike | undefined,
	toolCallIds: ReadonlySet<string>,
): number {
	if (!session || toolCallIds.size === 0) return 0;
	const cache = sessionCaches.get(session);
	return cache ? cache.invalidateByToolCallIds(toolCallIds) : 0;
}
