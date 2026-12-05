import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneVerifiedMemoryDirectory } from "../src/core/verified-memory-prune.ts";
import { MAX_MEMORY_RECORDS, VerifiedMemoryStore } from "../src/core/verified-memory-store.ts";

describe.skipIf(process.platform === "win32")(
	"N25: verified-memory prune separates transient I/O errors from deletion",
	() => {
		let root: string;
		let store: VerifiedMemoryStore;

		beforeEach(() => {
			root = realpathSync(mkdtempSync(join(tmpdir(), "omk-n25-prune-")));
			writeFileSync(
				join(root, "facts.txt"),
				`${Array.from({ length: 40 }, (_, i) => `fact line ${i + 1}: deterministic token policy ${i + 1}`).join("\n")}\n`,
			);
			store = new VerifiedMemoryStore(root);
		});

		afterEach(() => {
			try {
				chmodSync(join(root, "facts.txt"), 0o644);
			} catch {
				// ignore when already deleted
			}
			rmSync(root, { recursive: true, force: true });
		});

		it("preserves records on transient disk I/O errors and unverifiable source failures instead of deleting them", () => {
			const r1 = store.remember({ path: "facts.txt", startLine: 1, endLine: 1 });
			const r2 = store.remember({ path: "facts.txt", startLine: 2, endLine: 2 });
			expect(r1.verdict).toBe("accept");
			expect(r2.verdict).toBe("accept");
			if (r1.verdict !== "accept" || r2.verdict !== "accept") throw new Error("setup failed");

			const directory = join(root, ".omk", "verified-memory");
			const filenames = readdirSync(directory)
				.filter((f) => f.endsWith(".json") && !f.endsWith(".revoked.json"))
				.sort();
			expect(filenames).toHaveLength(2);

			// 1. Transient disk I/O error (EIO) while reading source -> preserved, NOT unlinked
			const ioErr = Object.assign(new Error("input/output error"), { code: "EIO" });
			const ioResult = pruneVerifiedMemoryDirectory({
				workspaceRoot: root,
				directory,
				filenames,
				nowMs: Date.now(),
				hasTombstone: () => false,
				readPrivateRecord: (p) => JSON.parse(readFileSync(p, "utf8")),
				readSource: () => {
					throw ioErr;
				},
			});
			expect(ioResult).toEqual({
				removedExpired: 0,
				removedRevoked: 0,
				removedStale: 0,
				preservedUnverified: 2,
				kept: 2,
			});
			expect(existsSync(join(directory, `${r1.recordId}.json`))).toBe(true);
			expect(existsSync(join(directory, `${r2.recordId}.json`))).toBe(true);

			// 2. Transient disk I/O error while reading private record -> preserved, NOT unlinked
			const recErr = Object.assign(new Error("resource busy"), { code: "EBUSY" });
			const recIoResult = pruneVerifiedMemoryDirectory({
				workspaceRoot: root,
				directory,
				filenames,
				nowMs: Date.now(),
				hasTombstone: () => false,
				readPrivateRecord: () => {
					throw recErr;
				},
			});
			expect(recIoResult).toEqual({
				removedExpired: 0,
				removedRevoked: 0,
				removedStale: 0,
				preservedUnverified: 2,
				kept: 2,
			});
			expect(existsSync(join(directory, `${r1.recordId}.json`))).toBe(true);
			expect(existsSync(join(directory, `${r2.recordId}.json`))).toBe(true);

			// 3. Unverifiable source error (e.g., concurrent change during read) -> preserved for re-verification
			const raceResult = pruneVerifiedMemoryDirectory({
				workspaceRoot: root,
				directory,
				filenames,
				nowMs: Date.now(),
				hasTombstone: () => false,
				readPrivateRecord: (p) => JSON.parse(readFileSync(p, "utf8")),
				readSource: () => {
					throw new Error("memory source changed during read");
				},
			});
			expect(raceResult.removedStale).toBe(0);
			expect(raceResult.preservedUnverified).toBe(2);
			expect(raceResult.kept).toBe(2);
			expect(existsSync(join(directory, `${r1.recordId}.json`))).toBe(true);
			expect(existsSync(join(directory, `${r2.recordId}.json`))).toBe(true);
		});

		it("still deletes TTL-expired, user-revoked, and confirmed source-drifted records", () => {
			const expired = store.remember({ path: "facts.txt", startLine: 1, endLine: 1, ttlMs: 1_000 });
			const revoked = store.remember({ path: "facts.txt", startLine: 2, endLine: 2 });
			const drifted = store.remember({ path: "facts.txt", startLine: 3, endLine: 3 });
			if (expired.verdict !== "accept" || revoked.verdict !== "accept" || drifted.verdict !== "accept") {
				throw new Error("setup failed");
			}
			store.forget(revoked.recordId);

			// Edit line 3 so drifted record has confirmed source change
			const lines = readFileSync(join(root, "facts.txt"), "utf8").split("\n");
			lines[2] = "fact line 3: confirmed modified content";
			writeFileSync(join(root, "facts.txt"), lines.join("\n"));

			const result = store.prune(Date.now() + 2_000);
			expect(result.removedExpired).toBe(1);
			expect(result.removedRevoked).toBe(1);
			expect(result.removedStale).toBe(1);
			expect(result.preservedUnverified).toBe(0);
			expect(result.kept).toBe(0);
		});

		it("preserves records on EACCES (0o000) during auto-prune at MAX_MEMORY_RECORDS and excludes them from retrieve until readable again", () => {
			if (typeof process.getuid === "function" && process.getuid() === 0) return;
			for (let i = 1; i <= MAX_MEMORY_RECORDS; i += 1) {
				expect(store.remember({ path: "facts.txt", startLine: i, endLine: i }).verdict).toBe("accept");
			}
			const directory = join(root, ".omk", "verified-memory");
			expect(readdirSync(directory).filter((f) => f.endsWith(".json") && !f.endsWith(".revoked.json"))).toHaveLength(
				MAX_MEMORY_RECORDS,
			);

			// Temporarily make source unreadable -> transient EACCES
			chmodSync(join(root, "facts.txt"), 0o000);

			// Search excludes unreadable records without throwing
			const duringOutage = store.retrieve();
			expect(duringOutage.records).toEqual([]);
			expect(duringOutage.omitted).toBe(MAX_MEMORY_RECORDS);

			// Explicit prune during outage preserves all 32 records on disk
			const pruned = store.prune();
			expect(pruned.removedStale).toBe(0);
			expect(pruned.preservedUnverified).toBe(MAX_MEMORY_RECORDS);
			expect(pruned.kept).toBe(MAX_MEMORY_RECORDS);
			expect(readdirSync(directory).filter((f) => f.endsWith(".json") && !f.endsWith(".revoked.json"))).toHaveLength(
				MAX_MEMORY_RECORDS,
			);

			// Restore readability -> all 32 records recover cleanly on re-verification!
			chmodSync(join(root, "facts.txt"), 0o644);
			const recovered = store.retrieve();
			expect(recovered.records).toHaveLength(MAX_MEMORY_RECORDS);
			expect(recovered.omitted).toBe(0);
		});
	},
);
