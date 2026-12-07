import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	applyCompactionStateSections,
	COMPACT_KEEP_USER_MESSAGES_ENV,
	COMPACT_STATE_SECTIONS_ENV,
	selectKeptUserMessagesBeforeCut,
	truncateToolResultForSummary,
} from "../src/core/compaction/compaction-candidates.ts";
import { applyCompactionKnowledgeTriage } from "../src/core/compaction/knowledge-triage.ts";
import {
	COMPACT_MASK_STALE_ENV,
	COMPACTION_MASK_RUN_LOG,
	ObservationMasker,
} from "../src/core/compaction/observation-masking.ts";
import { serializeConversation } from "../src/core/compaction/utils.ts";
import { RUN_LOG_DIR_ENV } from "../src/core/run-log.ts";
import { buildSessionContext, type SessionEntry } from "../src/core/session-manager.ts";

let logDir: string;
let savedC1: string | undefined;
let savedC2: string | undefined;
let savedC3: string | undefined;
let savedLogDir: string | undefined;

beforeEach(() => {
	logDir = mkdtempSync(join(tmpdir(), "omk-spec116-log-"));
	savedC1 = process.env[COMPACT_MASK_STALE_ENV];
	savedC2 = process.env[COMPACT_STATE_SECTIONS_ENV];
	savedC3 = process.env[COMPACT_KEEP_USER_MESSAGES_ENV];
	savedLogDir = process.env[RUN_LOG_DIR_ENV];
	delete process.env[COMPACT_MASK_STALE_ENV];
	delete process.env[COMPACT_STATE_SECTIONS_ENV];
	delete process.env[COMPACT_KEEP_USER_MESSAGES_ENV];
	delete process.env[RUN_LOG_DIR_ENV];
});

afterEach(() => {
	if (savedC1 === undefined) delete process.env[COMPACT_MASK_STALE_ENV];
	else process.env[COMPACT_MASK_STALE_ENV] = savedC1;
	if (savedC2 === undefined) delete process.env[COMPACT_STATE_SECTIONS_ENV];
	else process.env[COMPACT_STATE_SECTIONS_ENV] = savedC2;
	if (savedC3 === undefined) delete process.env[COMPACT_KEEP_USER_MESSAGES_ENV];
	else process.env[COMPACT_KEEP_USER_MESSAGES_ENV] = savedC3;
	if (savedLogDir === undefined) delete process.env[RUN_LOG_DIR_ENV];
	else process.env[RUN_LOG_DIR_ENV] = savedLogDir;
	rmSync(logDir, { recursive: true, force: true });
});

function makeToolResult(id: string, body: string, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: body }],
		isError,
		timestamp: 1000,
	};
}

function makeUserEntry(id: string, parentId: string | null, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-07T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 1000 },
	};
}

describe("Spec 116 C1: OMK_COMPACT_MASK_STALE_TOOL_OUTPUT", () => {
	it("flag off returns original messages unchanged without mutating or logging", () => {
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const masker = new ObservationMasker();
		const body = "line\n".repeat(40);
		const messages: AgentMessage[] = Array.from({ length: 12 }, (_, i) => makeToolResult(`tc-${i}`, body));
		const result = masker.project(messages);
		expect(result.messages).toBe(messages);
		expect(result.stats).toEqual({ maskedCount: 0, maskedBytes: 0, watermark: 0 });
	});

	it("masks only results older than keepRecent in cache-stable polling steps", () => {
		process.env[COMPACT_MASK_STALE_ENV] = "1";
		const masker = new ObservationMasker();
		const bigBody = "output-line\n".repeat(30);

		// 9 results (excess = 4 < polling 5) -> watermark 0, nothing masked.
		const nine: AgentMessage[] = Array.from({ length: 9 }, (_, i) => makeToolResult(`tc-${i}`, bigBody));
		const p9 = masker.project(nine);
		expect(p9.stats.watermark).toBe(0);
		expect(p9.messages).toBe(nine);

		// 10..14 results -> watermark stays pinned at 5 across all 5 turns (cache stability).
		const ten: AgentMessage[] = Array.from({ length: 10 }, (_, i) => makeToolResult(`tc-${i}`, bigBody));
		const p10 = masker.project(ten);
		expect(p10.stats.watermark).toBe(5);
		expect(p10.stats.maskedCount).toBe(5);

		const fourteen: AgentMessage[] = [
			...ten,
			...Array.from({ length: 4 }, (_, i) => makeToolResult(`tc-${10 + i}`, bigBody)),
		];
		const p14 = masker.project(fourteen);
		expect(p14.stats.watermark).toBe(5);
		expect(p14.stats.maskedCount).toBe(5);
		// Prefix 0..9 stays identical reference-for-reference across turns 10..14.
		for (let i = 0; i < 10; i++) {
			expect(p14.messages[i]).toBe(p10.messages[i]);
		}
		const maskedText = ((p10.messages[0] as ToolResultMessage).content[0] as { text: string }).text;
		expect(maskedText).toMatch(/^\[old tool output: \d+ lines, \d+ bytes omitted; re-run to see\]$/);
		// Original array & messages were not mutated.
		expect(((ten[0] as ToolResultMessage).content[0] as { text: string }).text).toBe(bigBody);
	});

	it("never masks error results or kept-tail protected results and logs counts only", () => {
		process.env[COMPACT_MASK_STALE_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const masker = new ObservationMasker();
		const bigBody = "error-details\n".repeat(30);
		const messages: AgentMessage[] = [
			makeToolResult("tc-err", bigBody, true),
			makeToolResult("tc-kept", bigBody, false),
			...Array.from({ length: 8 }, (_, i) => makeToolResult(`tc-${i}`, bigBody, false)),
		];
		const res = masker.project(messages, {
			protectedToolCallIds: new Set(["tc-kept"]),
			sessionId: "sess-1",
		});
		expect(res.messages[0]).toBe(messages[0]);
		expect(res.messages[1]).toBe(messages[1]);
		expect(res.stats.maskedCount).toBe(3);

		const logLines = readFileSync(join(logDir, `${COMPACTION_MASK_RUN_LOG}.jsonl`), "utf-8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(logLines).toHaveLength(1);
		expect(logLines[0]).toMatchObject({
			event: "compaction_mask",
			sessionId: "sess-1",
			maskedCount: 3,
			watermark: 5,
		});
		expect(JSON.stringify(logLines[0])).not.toContain("error-details");
	});
});

describe("Spec 116 C2: OMK_COMPACT_STATE_SECTIONS", () => {
	it("flag off keeps prompt and head-only tool truncation byte-identical", () => {
		const base = "## Critical Context\n- x\n\nKeep each section concise.";
		expect(applyCompactionStateSections(base, false)).toBe(base);
		expect(applyCompactionStateSections(base, true)).toBe(base);

		const longOut = `HEAD-START-${"a".repeat(2500)}-TAIL-ERROR-END`;
		const truncated = truncateToolResultForSummary(longOut, 200);
		expect(truncated).toContain("HEAD-START");
		expect(truncated).not.toContain("TAIL-ERROR-END");
	});

	it("flag on adds Tests & Errors and Repository State headings, preserves tail errors, and keeps spec 018 rules", () => {
		process.env[COMPACT_STATE_SECTIONS_ENV] = "1";
		const base = "## Critical Context\n- x\n\nKeep each section concise.";
		const initial = applyCompactionStateSections(base, false);
		const updated = applyCompactionStateSections(base, true);
		expect(initial).toContain("## Tests & Errors");
		expect(initial).toContain("## Repository State");
		expect(updated).toContain("## Tests & Errors");
		expect(updated).toContain("## Repository State");

		const longOut = `HEAD-START-${"a".repeat(2500)}-TAIL-ERROR-END`;
		const serialized = serializeConversation([makeToolResult("t1", longOut)]);
		expect(serialized).toContain("HEAD-START");
		expect(serialized).toContain("TAIL-ERROR-END");

		const ruleEntry = makeUserEntry("u-rule", null, "RULE: Never edit package-lock.json");
		const ruleMessage = ruleEntry.type === "message" ? ruleEntry.message : undefined;
		const triaged = applyCompactionKnowledgeTriage({
			generatedSummary:
				"## Goal\nFix bug\n\n## Tests & Errors\n- vitest failed\n\n## Repository State\n- branch main",
			currentMessages: ruleMessage ? [ruleMessage] : [],
			currentEntries: [ruleEntry],
		});
		expect(triaged.summary).toContain("## Tests & Errors");
		expect(triaged.summary).toContain("Preserved Rules & Invariants");
	});
});

describe("Spec 116 C3: OMK_COMPACT_KEEP_USER_MESSAGES", () => {
	it("flag off keeps buildSessionContext output identical; flag on inserts recent pre-cut user messages verbatim", () => {
		const entries: SessionEntry[] = [
			makeUserEntry("u1", null, "First user instruction: keep API backward compatible."),
			makeUserEntry("u2", "u1", "Second user instruction: add regression tests."),
			makeUserEntry("u3", "u2", "Duplicate kept instruction."),
			makeUserEntry("u4", "u3", "Duplicate kept instruction."),
			{
				type: "compaction",
				id: "c1",
				parentId: "u4",
				timestamp: "2026-12-07T00:01:00.000Z",
				summary: "Compacted summary.",
				firstKeptEntryId: "u4",
				tokensBefore: 50000,
			},
		];

		delete process.env[COMPACT_KEEP_USER_MESSAGES_ENV];
		const ctxOff = buildSessionContext(entries);
		expect(ctxOff.messages.map((m) => m.role)).toEqual(["compactionSummary", "user"]);

		process.env[COMPACT_KEEP_USER_MESSAGES_ENV] = "1";
		const ctxOn = buildSessionContext(entries);
		expect(ctxOn.messages.map((m) => m.role)).toEqual(["user", "user", "compactionSummary", "user"]);
		expect((ctxOn.messages[0] as { content: string }).content).toContain("First user instruction");
		expect((ctxOn.messages[1] as { content: string }).content).toContain("Second user instruction");
		// u3 was deduped because its text already exists in kept tail u4.
		expect(
			ctxOn.messages.filter(
				(m) => m.role === "user" && (m as { content: string }).content === "Duplicate kept instruction.",
			),
		).toHaveLength(1);
	});

	it("respects the token budget newest-first when pre-cut user messages exceed budget", () => {
		const entries: SessionEntry[] = [
			makeUserEntry("u1", null, "A".repeat(400)),
			makeUserEntry("u2", "u1", "B".repeat(200)),
			makeUserEntry("u3", "u2", "C".repeat(200)),
			{
				type: "compaction",
				id: "c1",
				parentId: "u3",
				timestamp: "2026-12-07T00:01:00.000Z",
				summary: "Summary",
				firstKeptEntryId: "c1",
				tokensBefore: 1000,
			},
		];
		// Budget 120 tokens fits u3 (50) + u2 (50) = 100, skips u1 (100 more -> 200 > 120).
		const picked = selectKeptUserMessagesBeforeCut(entries, 3, "c1", 120);
		expect(picked).toHaveLength(2);
		expect((picked[0] as { content: string }).content).toBe("B".repeat(200));
		expect((picked[1] as { content: string }).content).toBe("C".repeat(200));
	});
});
