import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUN_LOG_DIR_ENV } from "../src/core/run-log.ts";
import { createEditTool } from "../src/core/tools/edit.ts";
import { editPathHash } from "../src/core/tools/edit-match-observe.ts";
import { getFileMutationGeneration } from "../src/core/tools/file-mutation-queue.ts";
import {
	FILE_READ_LEDGER_CAP,
	FileReadLedger,
	WRITE_STALE_GUARD_ENV,
	WRITE_STALE_GUARD_RUN_LOG,
} from "../src/core/tools/file-read-ledger.ts";
import { createReadTool } from "../src/core/tools/read.ts";
import { createWriteTool } from "../src/core/tools/write.ts";

let dir: string;
let logDir: string;
let savedFlag: string | undefined;
let savedLogDir: string | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "omk-spec115-"));
	logDir = mkdtempSync(join(tmpdir(), "omk-spec115-log-"));
	savedFlag = process.env[WRITE_STALE_GUARD_ENV];
	savedLogDir = process.env[RUN_LOG_DIR_ENV];
	delete process.env[WRITE_STALE_GUARD_ENV];
	delete process.env[RUN_LOG_DIR_ENV];
});

afterEach(() => {
	if (savedFlag === undefined) delete process.env[WRITE_STALE_GUARD_ENV];
	else process.env[WRITE_STALE_GUARD_ENV] = savedFlag;
	if (savedLogDir === undefined) delete process.env[RUN_LOG_DIR_ENV];
	else process.env[RUN_LOG_DIR_ENV] = savedLogDir;
	rmSync(dir, { recursive: true, force: true });
	rmSync(logDir, { recursive: true, force: true });
});

function readGuardLogs(): Record<string, unknown>[] {
	try {
		return readFileSync(join(logDir, `${WRITE_STALE_GUARD_RUN_LOG}.jsonl`), "utf-8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	} catch {
		return [];
	}
}

function createSessionTools(cwd: string, ledger = new FileReadLedger()) {
	return {
		ledger,
		read: createReadTool(cwd, { readLedger: ledger }),
		write: createWriteTool(cwd, { readLedger: ledger }),
		edit: createEditTool(cwd, { readLedger: ledger }),
	};
}

describe("Spec 115: OMK_WRITE_STALE_GUARD", () => {
	it("1. flag off allows write over unread file with identical output and zero ledger entries", async () => {
		const target = join(dir, "existing.txt");
		writeFileSync(target, "original");
		const { ledger, read, write } = createSessionTools(dir);
		await read.execute("r1", { path: "existing.txt" });
		expect(ledger.size).toBe(0);
		const res = await write.execute("w1", { path: "existing.txt", content: "replaced" });
		expect(readFileSync(target, "utf-8")).toBe("replaced");
		expect((res.content[0] as { text: string }).text).toContain("Successfully wrote");
		expect(ledger.size).toBe(0);
	});

	it("2. enforce mode allows writing a new file without prior read", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const { write } = createSessionTools(dir);
		await write.execute("w1", { path: "brand-new.txt", content: "hello" });
		expect(readFileSync(join(dir, "brand-new.txt"), "utf-8")).toBe("hello");
	});

	it("3. enforce mode refuses write over unread existing file and keeps original bytes", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const target = join(dir, "unread.txt");
		writeFileSync(target, "keep-me");
		const { write } = createSessionTools(dir);
		await expect(write.execute("w1", { path: "unread.txt", content: "overwrite" })).rejects.toThrow(
			/Refusing to overwrite unread\.txt.*Read the file first/,
		);
		expect(readFileSync(target, "utf-8")).toBe("keep-me");
	});

	it("4. enforce mode allows write after full read or partial offset/limit read", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const target = join(dir, "doc.txt");
		writeFileSync(target, "line1\nline2\nline3\n");
		const { read, write } = createSessionTools(dir);
		await read.execute("r1", { path: "doc.txt", offset: 1, limit: 1 });
		await write.execute("w1", { path: "doc.txt", content: "updated\n" });
		expect(readFileSync(target, "utf-8")).toBe("updated\n");
	});

	it("5. enforce mode refuses write when file changed externally after read", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const target = join(dir, "stale.txt");
		writeFileSync(target, "v1");
		const { read, write } = createSessionTools(dir);
		await read.execute("r1", { path: "stale.txt" });
		writeFileSync(target, "external-v2");
		await expect(write.execute("w1", { path: "stale.txt", content: "model-v2" })).rejects.toThrow(
			/Refusing to overwrite stale\.txt.*changed on disk.*Read the file first/,
		);
		expect(readFileSync(target, "utf-8")).toBe("external-v2");
	});

	it("6. hash refresh allows read->write->write, read->edit->write, and new-write->write", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const { read, write, edit } = createSessionTools(dir);
		const f1 = join(dir, "chain1.txt");
		writeFileSync(f1, "alpha");
		await read.execute("r1", { path: "chain1.txt" });
		await write.execute("w1", { path: "chain1.txt", content: "beta" });
		await write.execute("w2", { path: "chain1.txt", content: "gamma" });
		expect(readFileSync(f1, "utf-8")).toBe("gamma");

		const f2 = join(dir, "chain2.txt");
		writeFileSync(f2, "one\ntwo\n");
		await read.execute("r2", { path: "chain2.txt" });
		await edit.execute("e1", { path: "chain2.txt", edits: [{ oldText: "one", newText: "ONE" }] });
		await write.execute("w3", { path: "chain2.txt", content: "final\n" });
		expect(readFileSync(f2, "utf-8")).toBe("final\n");

		await write.execute("w4", { path: "fresh.txt", content: "v1" });
		await write.execute("w5", { path: "fresh.txt", content: "v2" });
		expect(readFileSync(join(dir, "fresh.txt"), "utf-8")).toBe("v2");
	});

	it("7. refusal messages name the path and instruct Read the file first", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const p = join(dir, "msg.txt");
		writeFileSync(p, "init");
		const { read, write } = createSessionTools(dir);
		await expect(write.execute("w1", { path: "msg.txt", content: "x" })).rejects.toThrow(
			"Refusing to overwrite msg.txt: it exists and was not read in this session. Read the file first, then write (or use edit).",
		);
		await read.execute("r1", { path: "msg.txt" });
		writeFileSync(p, "extern");
		await expect(write.execute("w2", { path: "msg.txt", content: "y" })).rejects.toThrow(
			"Refusing to overwrite msg.txt: it changed on disk since you last read it. Read the file first, then write.",
		);
	});

	it("8. shadow mode matches flag-off output and logs pathHash only (never raw path or content)", async () => {
		const target = join(dir, "shadow.txt");
		writeFileSync(target, "secret-body-v1");
		delete process.env[WRITE_STALE_GUARD_ENV];
		const offTools = createSessionTools(dir);
		const offRes = await offTools.write.execute("w-off", { path: "shadow.txt", content: "new-body" });

		writeFileSync(target, "secret-body-v1");
		process.env[WRITE_STALE_GUARD_ENV] = "shadow";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const shadowTools = createSessionTools(dir);
		const shadowRes = await shadowTools.write.execute("w-on", { path: "shadow.txt", content: "new-body" });
		expect(shadowRes).toEqual(offRes);

		writeFileSync(target, "external-v2");
		await shadowTools.write.execute("w-on-2", { path: "shadow.txt", content: "after-ext" });

		const logs = readGuardLogs();
		expect(logs).toHaveLength(2);
		const expectedHash = editPathHash(target);
		expect(logs[0]).toMatchObject({
			event: "write_stale_guard",
			mode: "shadow",
			reason: "not_read",
			pathHash: expectedHash,
		});
		expect(logs[1]).toMatchObject({
			event: "write_stale_guard",
			mode: "shadow",
			reason: "changed_on_disk",
			pathHash: expectedHash,
		});
		for (const entry of logs) {
			expect("path" in entry).toBe(false);
			expect(JSON.stringify(entry)).not.toContain("shadow.txt");
			expect(JSON.stringify(entry)).not.toContain("secret-body");
		}
	});

	it("9. LRU cap evicts oldest after 1000 entries and touching promotes to most recent", () => {
		const ledger = new FileReadLedger(FILE_READ_LEDGER_CAP);
		const first = join(dir, "file-0.txt");
		const second = join(dir, "file-1.txt");
		ledger.recordBytes(first, "v0");
		ledger.recordBytes(second, "v1");
		// Touch first so second becomes the least-recently-used entry.
		expect(ledger.get(first)).toBeDefined();
		for (let i = 2; i <= FILE_READ_LEDGER_CAP; i++) {
			ledger.recordBytes(join(dir, `file-${i}.txt`), `v${i}`);
		}
		expect(ledger.size).toBe(FILE_READ_LEDGER_CAP);
		expect(ledger.get(first)).toBeDefined();
		expect(ledger.get(second)).toBeUndefined();
	});

	it("10. symlink path and dot-dot path resolve to the same ledger key", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const realTarget = join(dir, "real.txt");
		const linkTarget = join(dir, "link.txt");
		writeFileSync(realTarget, "hello");
		symlinkSync(realTarget, linkTarget);
		const { read, write } = createSessionTools(dir);
		await read.execute("r1", { path: "link.txt" });
		await write.execute("w1", { path: "./sub/../real.txt", content: "updated" });
		expect(readFileSync(realTarget, "utf-8")).toBe("updated");
	});

	it("11. enforce mode allows overwriting an empty existing file without prior read", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const empty = join(dir, "empty.txt");
		writeFileSync(empty, "");
		const { write } = createSessionTools(dir);
		await write.execute("w1", { path: "empty.txt", content: "filled" });
		expect(readFileSync(empty, "utf-8")).toBe("filled");
	});

	it("12. custom remote operations skip the local stale guard", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const target = join(dir, "remote.txt");
		writeFileSync(target, "exists");
		let written = "";
		const remoteWrite = createWriteTool(dir, {
			readLedger: new FileReadLedger(),
			operations: {
				mkdir: async () => {},
				writeFile: async (_p, c) => {
					written = c;
				},
			},
		});
		await remoteWrite.execute("w1", { path: "remote.txt", content: "remote-ok" });
		expect(written).toBe("remote-ok");
	});

	it("13. refused write does not bump getFileMutationGeneration and leaves queue unlocked", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const target = join(dir, "queue.txt");
		writeFileSync(target, "initial");
		const { read, write } = createSessionTools(dir);
		const genBefore = getFileMutationGeneration();
		await expect(write.execute("w1", { path: "queue.txt", content: "blocked" })).rejects.toThrow(/Refusing/);
		expect(getFileMutationGeneration()).toBe(genBefore);
		await read.execute("r1", { path: "queue.txt" });
		await write.execute("w2", { path: "queue.txt", content: "allowed" });
		expect(readFileSync(target, "utf-8")).toBe("allowed");
		expect(getFileMutationGeneration()).toBe(genBefore + 1);
	});

	it("14. ledgers are isolated per session", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		const target = join(dir, "shared.txt");
		writeFileSync(target, "v1");
		const s1 = createSessionTools(dir);
		const s2 = createSessionTools(dir);
		await s1.read.execute("r1", { path: "shared.txt" });
		await expect(s2.write.execute("w1", { path: "shared.txt", content: "from-s2" })).rejects.toThrow(/not read/);
		await s1.write.execute("w2", { path: "shared.txt", content: "from-s1" });
		expect(readFileSync(target, "utf-8")).toBe("from-s1");
	});

	it("15. OMK_WRITE_STALE_GUARD=enforce activates enforce mode identically to 1", async () => {
		process.env[WRITE_STALE_GUARD_ENV] = "enforce";
		const target = join(dir, "enforce-word.txt");
		writeFileSync(target, "original");
		const { read, write } = createSessionTools(dir);
		await expect(write.execute("w1", { path: "enforce-word.txt", content: "clobber" })).rejects.toThrow(/not read/);
		await read.execute("r1", { path: "enforce-word.txt" });
		await write.execute("w2", { path: "enforce-word.txt", content: "updated" });
		expect(readFileSync(target, "utf-8")).toBe("updated");
	});
});
