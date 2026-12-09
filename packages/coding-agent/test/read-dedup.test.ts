import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applySessionOutboundContext,
	COMPACT_MASK_STALE_ENV,
	ObservationMasker,
} from "../src/core/compaction/observation-masking.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { sha256Bytes } from "../src/core/tools/file-read-ledger.ts";
import { createReadTool, createReadToolDefinition, type ReadToolDetails } from "../src/core/tools/read.ts";
import {
	isReadDedupEnabled,
	READ_DEDUP_ENV,
	READ_DEDUP_MIN_BYTES,
	ReadDedupCache,
	type ReadDedupSessionLike,
} from "../src/core/tools/read-dedup.ts";

let dir: string;
let savedFlag: string | undefined;
const spillDirsToClean: string[] = [];

function getText(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function makeLargeContent(lineCount = 40, prefix = "line"): string {
	return Array.from({ length: lineCount }, (_, index) => `${prefix}-${index + 1}: ${"x".repeat(40)}`).join("\n");
}

function makeSessionCtx(sessionManager: ReadDedupSessionLike): ExtensionContext {
	return { sessionManager } as unknown as ExtensionContext;
}

function trackSpill(details: ReadToolDetails | undefined): void {
	if (details?.fullOutputPath) {
		spillDirsToClean.push(dirname(details.fullOutputPath));
	}
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "omk-read-dedup-"));
	savedFlag = process.env[READ_DEDUP_ENV];
	delete process.env[READ_DEDUP_ENV];
});

afterEach(() => {
	if (savedFlag === undefined) delete process.env[READ_DEDUP_ENV];
	else process.env[READ_DEDUP_ENV] = savedFlag;
	rmSync(dir, { recursive: true, force: true });
	while (spillDirsToClean.length > 0) {
		const spillDir = spillDirsToClean.pop();
		if (spillDir) rmSync(spillDir, { recursive: true, force: true });
	}
});

describe("OMK_READ_DEDUP", () => {
	it("preserves flag-off G0 parity across repeated identical reads", async () => {
		expect(isReadDedupEnabled({})).toBe(false);
		expect(isReadDedupEnabled({ [READ_DEDUP_ENV]: "0" })).toBe(false);
		expect(isReadDedupEnabled({ [READ_DEDUP_ENV]: "1" })).toBe(true);

		const file = join(dir, "doc.txt");
		const content = makeLargeContent(40);
		writeFileSync(file, content);

		const readTool = createReadTool(dir);
		const first = await readTool.execute("r1", { path: "doc.txt" });
		const second = await readTool.execute("r2", { path: "doc.txt" });

		expect(getText(first)).toBe(content);
		expect(getText(second)).toBe(content);
		expect(first.details).toBeUndefined();
		expect(second.details).toBeUndefined();
	});

	it("stubs unchanged repeat read (>= 1KB) and reprints on immediate 3rd read", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const file = join(dir, "big.txt");
		const content = makeLargeContent(40);
		writeFileSync(file, content);
		const expectedPrefix = sha256Bytes(content).sha256.slice(0, 12);

		const readTool = createReadTool(dir);
		const first = await readTool.execute("r1", { path: "big.txt" });
		expect(getText(first)).toBe(content);
		expect(first.details).toBeUndefined();

		const second = await readTool.execute("r2", { path: "big.txt" });
		const secondText = getText(second);
		const secondDetails = second.details as ReadToolDetails | undefined;
		expect(secondText).toContain("[Unchanged since prior read in this session: big.txt lines 1-40");
		expect(secondText).toContain(`sha256 ${expectedPrefix}`);
		expect(secondText).toContain("call read again with the same range if you need it reprinted.]");
		expect(secondDetails?.deduplicated?.savedBytes).toBeGreaterThan(0);
		expect(secondDetails?.deduplicated?.sha256Prefix).toBe(expectedPrefix);

		const third = await readTool.execute("r3", { path: "big.txt" });
		expect(getText(third)).toBe(content);
		expect((third.details as ReadToolDetails | undefined)?.deduplicated).toBeUndefined();

		const fourth = await readTool.execute("r4", { path: "big.txt" });
		expect(getText(fourth)).toContain("[Unchanged since prior read in this session:");
		expect((fourth.details as ReadToolDetails | undefined)?.deduplicated?.savedBytes).toBeGreaterThan(0);
	});

	it("invalidates immediately when file changes on disk", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const file = join(dir, "mutable.txt");
		const v1 = makeLargeContent(40, "v1");
		const v2 = makeLargeContent(40, "v2");
		writeFileSync(file, v1);

		const readTool = createReadTool(dir);
		expect(getText(await readTool.execute("r1", { path: "mutable.txt" }))).toBe(v1);
		expect(getText(await readTool.execute("r2", { path: "mutable.txt" }))).toContain(
			"[Unchanged since prior read in this session:",
		);

		writeFileSync(file, v2);
		const afterEdit = await readTool.execute("r3", { path: "mutable.txt" });
		expect(getText(afterEdit)).toBe(v2);
		expect((afterEdit.details as ReadToolDetails | undefined)?.deduplicated).toBeUndefined();

		const repeatV2 = await readTool.execute("r4", { path: "mutable.txt" });
		expect(getText(repeatV2)).toContain("[Unchanged since prior read in this session:");
	});

	it("keeps different offset/limit ranges isolated without colliding", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const file = join(dir, "ranges.txt");
		const content = `${makeLargeContent(80)}\n`;
		writeFileSync(file, content);

		const readTool = createReadTool(dir);
		const range1 = await readTool.execute("r1", { path: "ranges.txt", offset: 1, limit: 30 });
		const range2 = await readTool.execute("r2", { path: "ranges.txt", offset: 31, limit: 30 });
		const limitAllLines = await readTool.execute("r3", { path: "ranges.txt", offset: 1, limit: 80 });
		const fullFile = await readTool.execute("r4", { path: "ranges.txt" });

		expect((range1.details as ReadToolDetails | undefined)?.deduplicated).toBeUndefined();
		expect((range2.details as ReadToolDetails | undefined)?.deduplicated).toBeUndefined();
		expect((limitAllLines.details as ReadToolDetails | undefined)?.deduplicated).toBeUndefined();
		expect((fullFile.details as ReadToolDetails | undefined)?.deduplicated).toBeUndefined();
		expect(getText(fullFile)).toBe(content);

		const repeatRange1 = await readTool.execute("r5", { path: "ranges.txt", offset: 1, limit: 30 });
		expect(getText(repeatRange1)).toContain("lines 1-30");
		expect((repeatRange1.details as ReadToolDetails | undefined)?.deduplicated?.savedBytes).toBeGreaterThan(0);
	});

	it("invalidates on compaction entry and isolates distinct session objects", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const file = join(dir, "sessioned.txt");
		const content = makeLargeContent(40);
		writeFileSync(file, content);

		const branch: { type: string; id: string }[] = [{ type: "message", id: "m1" }];
		const session1: ReadDedupSessionLike = {
			getSessionId: () => "session-1",
			getBranch: () => branch,
		};
		const session2: ReadDedupSessionLike = {
			getSessionId: () => "session-2",
			getBranch: () => [{ type: "message", id: "m1" }],
		};

		const readDef = createReadToolDefinition(dir);
		const ctx1 = makeSessionCtx(session1);
		const ctx2 = makeSessionCtx(session2);

		expect(getText(await readDef.execute("r1", { path: "sessioned.txt" }, undefined, undefined, ctx1))).toBe(content);
		expect(getText(await readDef.execute("r2", { path: "sessioned.txt" }, undefined, undefined, ctx1))).toContain(
			"[Unchanged since prior read in this session:",
		);

		const s2First = await readDef.execute("r3", { path: "sessioned.txt" }, undefined, undefined, ctx2);
		expect(getText(s2First)).toBe(content);
		expect(s2First.details?.deduplicated).toBeUndefined();

		branch.push({ type: "compaction", id: "c1" });
		const afterCompaction = await readDef.execute("r4", { path: "sessioned.txt" }, undefined, undefined, ctx1);
		expect(getText(afterCompaction)).toBe(content);
		expect(afterCompaction.details?.deduplicated).toBeUndefined();

		const repeatAfterCompaction = await readDef.execute("r5", { path: "sessioned.txt" }, undefined, undefined, ctx1);
		expect(getText(repeatAfterCompaction)).toContain("[Unchanged since prior read in this session:");
	});

	it("never stubs files smaller than 1024 bytes", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const file = join(dir, "small.txt");
		const content = "a".repeat(READ_DEDUP_MIN_BYTES - 1);
		writeFileSync(file, content);

		const cache = new ReadDedupCache();
		const readTool = createReadTool(dir, { readDedup: cache });
		const first = await readTool.execute("r1", { path: "small.txt" });
		const second = await readTool.execute("r2", { path: "small.txt" });

		expect(getText(first)).toBe(content);
		expect(getText(second)).toBe(content);
		expect(second.details).toBeUndefined();
		expect(cache.size).toBe(0);
	});

	it("bypasses dedup when custom operations are supplied", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const remoteBytes = Buffer.from(makeLargeContent(40), "utf-8");
		const readTool = createReadTool(dir, {
			operations: {
				access: async () => {},
				readFile: async () => remoteBytes,
			},
		});

		const first = await readTool.execute("r1", { path: "remote.txt" });
		const second = await readTool.execute("r2", { path: "remote.txt" });
		expect(getText(first)).toBe(remoteBytes.toString("utf-8"));
		expect(getText(second)).toBe(remoteBytes.toString("utf-8"));
		expect(second.details).toBeUndefined();
	});

	it("avoids creating a duplicate spill file when a truncated read is stubbed", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const file = join(dir, "huge.txt");
		const content = Array.from({ length: 2500 }, (_, i) => `Line ${i + 1}`).join("\n");
		writeFileSync(file, content);

		const readTool = createReadTool(dir);
		const first = await readTool.execute("r1", { path: "huge.txt" });
		const firstDetails = first.details as ReadToolDetails | undefined;
		trackSpill(firstDetails);
		expect(firstDetails?.truncation?.truncated).toBe(true);
		expect(firstDetails?.fullOutputPath).toBeDefined();
		expect(firstDetails?.fullOutputPath && existsSync(firstDetails.fullOutputPath)).toBe(true);

		const second = await readTool.execute("r2", { path: "huge.txt" });
		const secondDetails = second.details as ReadToolDetails | undefined;
		expect(getText(second)).toContain("lines 1-2000");
		expect(secondDetails?.deduplicated?.savedBytes).toBeGreaterThan(0);
		expect(secondDetails?.fullOutputPath).toBeUndefined();

		const third = await readTool.execute("r3", { path: "huge.txt" });
		const thirdDetails = third.details as ReadToolDetails | undefined;
		trackSpill(thirdDetails);
		expect(getText(third)).toContain("Line 2000");
		expect(thirdDetails?.fullOutputPath).toBeDefined();
		expect(thirdDetails?.deduplicated).toBeUndefined();
	});

	it("canonicalizes symlinks to the same dedup entry", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const realFile = join(dir, "real.txt");
		const linkFile = join(dir, "link.txt");
		const content = makeLargeContent(40);
		writeFileSync(realFile, content);
		symlinkSync(realFile, linkFile);

		const readTool = createReadTool(dir);
		expect(getText(await readTool.execute("r1", { path: "real.txt" }))).toBe(content);
		const viaLink = await readTool.execute("r2", { path: "link.txt" });
		expect(getText(viaLink)).toContain("[Unchanged since prior read in this session: link.txt");
		expect((viaLink.details as ReadToolDetails | undefined)?.deduplicated?.savedBytes).toBeGreaterThan(0);
	});

	it("evicts least recently used entries at cap and supports clear", () => {
		const cache = new ReadDedupCache(2);
		const bodyA = makeLargeContent(30, "a");
		const bodyB = makeLargeContent(30, "b");
		const bodyC = makeLargeContent(30, "c");
		const pathA = join(dir, "a.txt");
		const pathB = join(dir, "b.txt");
		const pathC = join(dir, "c.txt");
		writeFileSync(pathA, bodyA);
		writeFileSync(pathB, bodyB);
		writeFileSync(pathC, bodyC);

		const evalFile = (absolutePath: string, displayPath: string, text: string) =>
			cache.evaluate({
				absolutePath,
				displayPath,
				fileBytes: Buffer.from(text, "utf-8"),
				outputText: text,
				startLine: 1,
				endLine: 30,
				truncated: false,
			});

		expect(evalFile(pathA, "a.txt", bodyA)).toEqual({ kind: "miss" });
		expect(evalFile(pathB, "b.txt", bodyB)).toEqual({ kind: "miss" });
		expect(cache.size).toBe(2);

		expect(evalFile(pathA, "a.txt", bodyA).kind).toBe("stub");
		expect(evalFile(pathC, "c.txt", bodyC)).toEqual({ kind: "miss" });
		expect(cache.size).toBe(2);

		expect(evalFile(pathA, "a.txt", bodyA)).toEqual({ kind: "reprint" });
		expect(evalFile(pathB, "b.txt", bodyB)).toEqual({ kind: "miss" });
		expect(evalFile(pathC, "c.txt", bodyC)).toEqual({ kind: "miss" });

		cache.clear();
		expect(cache.size).toBe(0);
	});

	it("auto-invalidates deduplicated read entries when outbound observation masking evicts their toolResult", async () => {
		process.env[READ_DEDUP_ENV] = "1";
		const fileA = join(dir, "evicted.txt");
		const fileB = join(dir, "kept.txt");
		const bodyA = makeLargeContent(40, "evicted");
		const bodyB = makeLargeContent(40, "kept");
		writeFileSync(fileA, bodyA);
		writeFileSync(fileB, bodyB);

		const session = {
			getSessionId: () => "session-mask-sync",
			getBranch: () => [],
		};
		const ctx = makeSessionCtx(session);
		const readDef = createReadToolDefinition(dir);

		// Read fileA (id=r-evict) and fileB (id=r-keep).
		expect(getText(await readDef.execute("r-evict", { path: "evicted.txt" }, undefined, undefined, ctx))).toBe(bodyA);
		expect(getText(await readDef.execute("r-keep", { path: "kept.txt" }, undefined, undefined, ctx))).toBe(bodyB);

		// Build 11 tool results so ObservationMasker (keepRecent=5, pollingStep=5) masks the oldest 5 (including r-evict) while keeping r-keep.
		const messages: AgentMessage[] = [
			{
				role: "toolResult",
				toolCallId: "r-evict",
				toolName: "read",
				content: [{ type: "text", text: bodyA }],
				isError: false,
				timestamp: 1,
			},
		];
		for (let i = 0; i < 9; i++) {
			messages.push({
				role: "toolResult",
				toolCallId: `b-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: "x".repeat(400) }],
				isError: false,
				timestamp: 2 + i,
			});
		}
		messages.push({
			role: "toolResult",
			toolCallId: "r-keep",
			toolName: "read",
			content: [{ type: "text", text: bodyB }],
			isError: false,
			timestamp: 20,
		});

		const masker = new ObservationMasker();
		const env = { ...process.env, [COMPACT_MASK_STALE_ENV]: "1", [READ_DEDUP_ENV]: "1" };
		const projected = applySessionOutboundContext(masker, messages, session, undefined, env);
		expect(projected[0]).not.toBe(messages[0]);
		expect(projected[projected.length - 1]).toBe(messages[messages.length - 1]);

		// Re-reading fileA immediately returns full content (not a stale stub), while fileB still deduplicates.
		const rereadA = await readDef.execute("r-evict-2", { path: "evicted.txt" }, undefined, undefined, ctx);
		expect(getText(rereadA)).toBe(bodyA);
		expect(rereadA.details?.deduplicated).toBeUndefined();

		const rereadB = await readDef.execute("r-keep-2", { path: "kept.txt" }, undefined, undefined, ctx);
		expect(getText(rereadB)).toContain("[Unchanged since prior read in this session:");
		expect(rereadB.details?.deduplicated?.savedBytes).toBeGreaterThan(0);
	});
});
