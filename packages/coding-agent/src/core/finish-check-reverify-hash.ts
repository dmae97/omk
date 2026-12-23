/**
 * Deliverable fingerprints around the spec 032 verifier turn. A verifier that
 * changes a deliverable is void; omk records the change but does not restore it.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** Files above this size are compared by size only. */
export const FINISH_CHECK_REVERIFY_MAX_HASH_BYTES = 8 * 1024 * 1024;

/** Deliverables fingerprinted at once. */
export const FINISH_CHECK_REVERIFY_HASH_CONCURRENCY = 4;

const READ_CHUNK_BYTES = 64 * 1024;

async function fingerprint(path: string, maxBytes: number, signal: AbortSignal | undefined): Promise<string> {
	signal?.throwIfAborted();
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch {
		return "missing";
	}
	if (info.isDirectory()) return "directory";
	// Only regular files are opened: a device may never end, and opening a pipe can block.
	if (!info.isFile()) return "special";
	if (info.size > maxBytes) return `${info.size}:too-large`;
	let handle: FileHandle | undefined;
	try {
		// Non-blocking, so a path swapped for a pipe after the stat cannot block the open.
		handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
		if (!(await handle.stat()).isFile()) return "special";
		const hash = createHash("sha256");
		const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
		for (let total = 0; ; ) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) return `${info.size}:${hash.digest("hex")}`;
			total += bytesRead;
			// Some files report a smaller size than they hold, such as those under /proc.
			if (total > maxBytes) return `${info.size}:too-large`;
			hash.update(chunk.subarray(0, bytesRead));
		}
	} catch (error) {
		if (signal?.aborted) throw error;
		return `${info.size}:unreadable`;
	} finally {
		await handle?.close();
	}
}

/**
 * `size:sha256` per path (relative paths resolved against `cwd`), or `missing`, `directory`, `special`,
 * `<size>:too-large`, `<size>:unreadable`. At most {@link FINISH_CHECK_REVERIFY_HASH_CONCURRENCY} files
 * are read at once. Rejects when `signal` aborts.
 */
export async function hashDeliverables(
	paths: readonly string[],
	cwd: string,
	maxBytes = FINISH_CHECK_REVERIFY_MAX_HASH_BYTES,
	signal?: AbortSignal,
): Promise<Record<string, string>> {
	signal?.throwIfAborted();
	const results: string[] = new Array(paths.length);
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < paths.length) {
			const index = next++;
			results[index] = await fingerprint(resolve(cwd, paths[index]), maxBytes, signal);
		}
	};
	const workers = Math.min(FINISH_CHECK_REVERIFY_HASH_CONCURRENCY, paths.length);
	await Promise.all(Array.from({ length: workers }, worker));
	return Object.fromEntries(paths.map((path, index) => [path, results[index]]));
}

/** Paths whose fingerprint differs between two snapshots. */
export function changedDeliverables(before: Record<string, string>, after: Record<string, string>): string[] {
	return Object.keys(before).filter((path) => before[path] !== after[path]);
}
