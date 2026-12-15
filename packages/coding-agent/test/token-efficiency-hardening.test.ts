import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	COMPACT_STATE_SECTIONS_ENV,
	selectKeptUserMessagesBeforeCut,
	truncateToolResultForSummary,
} from "../src/core/compaction/compaction-candidates.ts";
import {
	compactionHysteresisConfigFor,
	getCompactionHeadroomThreshold,
} from "../src/core/compaction/compaction-headroom.ts";
import { OVERFLOW_EMERGENCY_SHED_ENV, shedOversizedToolResults } from "../src/core/compaction/emergency-shed.ts";
import {
	applySessionOutboundContext,
	COMPACT_MASK_STALE_ENV,
	ObservationMasker,
} from "../src/core/compaction/observation-masking.ts";
import {
	applyTieredObservationCompaction,
	TIERED_COMPACTION_ENV,
} from "../src/core/compaction/tiered-observation-compaction.ts";
import { buildCore4InitialPromptPrefix, INITIAL_PROMPT_BUDGET_TOKENS } from "../src/core/core4-lazy-schema.ts";
import { pruneToolResultByCodePoints } from "../src/core/frontier-harness/codepoint-prune.ts";
import { computePromptTokenBudget } from "../src/core/prompt-budget.ts";
import { resolveExtendedSystemPromptCache, splitsSurrogatePair } from "../src/core/system-prompt-cache-boundary.ts";
import { estimateTextTokens } from "../src/core/text-token-estimate.ts";
import { enforceToolResultBudget } from "../src/core/tool-result-budget.ts";
import { toolSchemaBudgetTokens } from "../src/core/tool-schema-budget.ts";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import { buildHeadTail } from "../src/core/tools/output-head-tail.ts";
import { ReadDedupCache } from "../src/core/tools/read-dedup.ts";
import { spillTier3BulkStdout } from "../src/core/tools/tier3-obs-spill.ts";
import { compactToolOutput } from "../src/core/tools/tool-output-compactor.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeCall(id: string, name: string, args: Record<string, unknown>, ts: number): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: args }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-6",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: ts,
	};
}

function makeResult(id: string, name: string, text: string, ts: number, isError = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text }],
		isError,
		timestamp: ts,
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("token-efficiency hardening regressions", () => {
	it("sanitizes NaN observation masking policies, reports net saved bytes, and pins kept-tail results under tiered compaction", () => {
		const masker = new ObservationMasker();
		const payload = "A".repeat(200);
		const msgs = Array.from({ length: 10 }, (_, i) => makeResult(`m-${i}`, "bash", payload, i + 1));

		const nanRes = masker.project(msgs, {
			policy: { keepRecent: Number.NaN, pollingStep: Number.NaN },
			env: { [COMPACT_MASK_STALE_ENV]: "1" },
		});
		expect(nanRes.stats.maskedCount).toBe(5);
		const origBytes = 5 * Buffer.byteLength(payload, "utf8");
		const afterBytes = nanRes.messages
			.slice(0, 5)
			.reduce(
				(s, m) =>
					s +
					Buffer.byteLength(
						(m as ToolResultMessage).content[0].type === "text"
							? ((m as ToolResultMessage).content[0] as { text: string }).text
							: "",
						"utf8",
					),
				0,
			);
		expect(nanRes.stats.maskedBytes).toBe(origBytes - afterBytes);

		const keptBody = Array.from({ length: 100 }, (_, i) => `kept line ${i}: ${"k".repeat(30)}`).join("\n");
		const keptMsgs: AgentMessage[] = [
			makeCall("kept-read", "read", { path: "src/kept.ts" }, 1),
			makeResult("kept-read", "read", keptBody, 2),
			makeCall("kept-edit", "edit", { path: "src/kept.ts" }, 3),
			makeResult("kept-edit", "edit", "ok", 4),
		];
		const out = applySessionOutboundContext(
			masker,
			keptMsgs,
			{
				getSessionId: () => "s-kept",
				getBranch: () => [
					{ type: "message", id: "e1", message: { role: "toolResult", toolCallId: "kept-read" } },
					{ type: "compaction", id: "c1", firstKeptEntryId: "e1" },
				],
			},
			undefined,
			{ [TIERED_COMPACTION_ENV]: "1" },
		);
		expect(((out[1] as ToolResultMessage).content[0] as { text: string }).text).toBe(keptBody);
	});

	it("folds superseded reads across canonical paths, apply_patch edits, and partial-to-full reads while deduplicating repeated failure frames", () => {
		const obsDir = makeTempDir("omk-tok-tiered-");
		const fileBody = Array.from({ length: 100 }, (_, i) => `export const x${i} = "${"v".repeat(30)}";`).join("\n");
		const sliceBody = Array.from({ length: 60 }, (_, i) => `const s${i} = "${"s".repeat(25)}";`).join("\n");
		const errText = [
			"FAIL test/auth.test.ts",
			...Array.from({ length: 70 }, () => "  at repeatFrame (src/a.ts:10:2)"),
			"AssertionError: expected token 42",
		].join("\n");
		const msgs: AgentMessage[] = [
			makeCall("r1", "read", { path: "./src/app.ts" }, 1),
			makeResult("r1", "read", fileBody, 2),
			makeCall("p1", "apply_patch", { patch: "*** Update File: src/app.ts\n@@\n-1\n+2" }, 3),
			makeResult("p1", "apply_patch", "ok", 4),
			makeCall("r2", "read", { path: "src/u.ts", offset: 1, limit: 60 }, 5),
			makeResult("r2", "read", sliceBody, 6),
			makeCall("r3", "read", { path: "./src/u.ts" }, 7),
			makeResult("r3", "read", fileBody, 8),
			makeCall("e1", "bash", { command: "npm test" }, 9),
			makeResult("e1", "bash", errText, 10, true),
		];
		const res = applyTieredObservationCompaction(msgs, {
			obsDir,
			failureMaxTokens: Number.NaN,
			bulkThresholdBytes: Number.NaN,
		});
		expect(res.stats.foldedSupersededReads).toBe(2);
		const outErr = ((res.messages[9] as ToolResultMessage).content[0] as { text: string }).text;
		expect(outErr).toContain("AssertionError: expected token 42");
		expect(outErr.length).toBeLessThan(1_800);
	});

	it("prevents token inflation across tool-output-compactor, read-dedup, codepoint-prune, tool-result-budget, and compaction-candidates", () => {
		const shortCompact = compactToolOutput("ok\nok\nok");
		expect(shortCompact.compactedBytes).toBeLessThanOrEqual(shortCompact.originalBytes);
		const noisyCompact = compactToolOutput(
			"PASS packages/core/test_a.test.ts   \nPASS packages/core/test_a.test.ts \nPASS packages/core/test_a.test.ts\nPASS packages/core/test_a.test.ts  ",
			{
				minRepeatRun: Number.NaN,
				maxConsecutiveBlankLines: Number.NaN,
			},
		);
		expect(noisyCompact.collapsedDuplicateLines).toBe(3);

		const dedup = new ReadDedupCache(Number.NaN, Number.NaN);
		const tiny = "short 20 bytes";
		expect(
			dedup.evaluate({
				absolutePath: "/tmp/a.txt",
				displayPath: "a.txt",
				fileBytes: Buffer.from(tiny),
				outputText: tiny,
				startLine: 1,
				endLine: 1,
				truncated: false,
			}).kind,
		).toBe("miss");
		const lowMin = new ReadDedupCache(10, 10);
		lowMin.evaluate({
			absolutePath: "/tmp/b.txt",
			displayPath: "b.txt",
			fileBytes: Buffer.from(tiny),
			outputText: tiny,
			startLine: 1,
			endLine: 1,
			truncated: false,
		});
		expect(
			lowMin.evaluate({
				absolutePath: "/tmp/b.txt",
				displayPath: "b.txt",
				fileBytes: Buffer.from(tiny),
				outputText: tiny,
				startLine: 1,
				endLine: 1,
				truncated: false,
			}).kind,
		).toBe("miss");

		const nearMsg = makeResult("p1", "bash", "x".repeat(1_050), 1);
		const pruned = pruneToolResultByCodePoints(nearMsg, {
			minCodePoints: 1_000,
			headCodePoints: 500,
			tailCodePoints: 500,
			marker: `[${"M".repeat(100)}]`,
		});
		expect(pruned.message).toBe(nearMsg);

		const spillBase = makeTempDir("omk-tok-trb-");
		// Use a deterministic nested directory so marker length exceeds the 5-char surplus even when os.tmpdir() is "/tmp".
		const spillDir = join(spillBase, "nested-long-spill-directory-for-non-inflation-check");
		mkdirSync(spillDir, { recursive: true });
		const trb = enforceToolResultBudget("custom_tool", [{ type: "text", text: "A".repeat(1_285) }], {
			maxCodePoints: 1_280,
			spillDir,
		});
		expect(trb.trimmed).toBe(false);

		const nearSummary = truncateToolResultForSummary("A".repeat(205), 200, { [COMPACT_STATE_SECTIONS_ENV]: "1" });
		expect(nearSummary.length).toBeLessThanOrEqual(205);
		expect(truncateToolResultForSummary("B".repeat(5_000), Number.NaN, { [COMPACT_STATE_SECTIONS_ENV]: "1" })).toBe(
			"",
		);
		expect(selectKeptUserMessagesBeforeCut([], 0, "x", Number.NaN)).toEqual([]);
	});

	it("bounds minified Tier-3 spills, giant OutputAccumulator logs, head-tail empty edges, CJK emergency shedding, Core-4 prefix, and budget math", async () => {
		const obsDir = makeTempDir("omk-tok-spill-");
		const minified = [
			`{"a":"${"m".repeat(12_000)}"}`,
			...Array.from({ length: 50 }, (_, i) => `line ${i}`),
			`{"z":"${"n".repeat(12_000)}"}`,
		].join("\n");
		const spilled = spillTier3BulkStdout(minified, { obsDir, thresholdBytes: 3_072 });
		expect(spilled.spilled).toBe(true);
		expect(Buffer.byteLength(spilled.content, "utf8")).toBeLessThanOrEqual(4_096);

		const acc = new OutputAccumulator({
			maxBytes: 10_000,
			maxLines: 500,
			tier3BulkSpill: true,
			tier3ObsDir: obsDir,
			headTail: true,
		});
		acc.append(
			Buffer.from(Array.from({ length: 1_500 }, (_, i) => `step ${i}: ${"q".repeat(70)}`).join("\n"), "utf8"),
		);
		acc.finish();
		const snap = acc.snapshot();
		await acc.closeTempFile();
		expect(snap.content).toContain("TIER_3_BULK_STDOUT");
		expect(Buffer.byteLength(snap.content, "utf8")).toBeLessThanOrEqual(4_500);

		const tight = buildHeadTail({
			headText: "a\nb\n",
			tailText: "y\nz\n",
			totalLines: 100,
			totalBytes: 5_000,
			maxLines: 5,
			maxBytes: 100,
			fullOutputPath: "/tmp/out.log",
		});
		expect(tight.headLines).toBe(0);
		expect(tight.content.startsWith("\n")).toBe(false);
		expect(tight.content.endsWith("\n")).toBe(false);

		const korean = makeResult("k1", "read", "한국어로그출력테스트데이터".repeat(1_500), 1);
		const shed = shedOversizedToolResults([korean], 12_000, {
			env: { [OVERFLOW_EMERGENCY_SHED_ENV]: "1" },
		});
		expect(shed.shedCount).toBe(1);
		expect(shed.savedChars).toBeGreaterThan(10_000);

		const c4 = buildCore4InitialPromptPrefix({
			cwd: `/ws/${"한".repeat(400)}/${"😀".repeat(200)}`,
			maxPrefixTokens: 256,
			activeTailSchemas: ["tool A", "tool A", "tool B"],
		});
		expect(splitsSurrogatePair(c4.prompt, c4.cacheBoundary)).toBe(false);
		expect(estimateTextTokens(c4.prompt.slice(0, c4.cacheBoundary)).tokens).toBeLessThanOrEqual(256);
		expect(c4.prompt.match(/tool A/g)).toHaveLength(1);
		expect(
			buildCore4InitialPromptPrefix({ cwd: "/ws", maxPrefixTokens: Number.NaN }).estimatedPrefixTokens,
		).toBeLessThanOrEqual(INITIAL_PROMPT_BUDGET_TOKENS);

		expect(
			resolveExtendedSystemPromptCache({ prompt: "prefix😀suffix", cacheBoundary: 7 }, "prefix😀suffix").bypass,
		).toBe(true);
		expect(
			resolveExtendedSystemPromptCache({ prompt: "prefix😀suffix", cacheBoundary: 7 }, "prefix😀suffix\nappended")
				.bypass,
		).toBe(true);
		expect(
			resolveExtendedSystemPromptCache({ prompt: "abc\uD800", cacheBoundary: 4 }, "abc\uD800\uDC00tail").bypass,
		).toBe(true);
		expect(
			resolveExtendedSystemPromptCache({ prompt: "prefix😀suffix", cacheBoundary: 7 }, "prefix😀suffix\nappended", {
				prefixBoundary: false,
			}).cause,
		).toBeUndefined();
		expect(resolveExtendedSystemPromptCache({ prompt: "hello", cacheBoundary: 999 }, "hello").bypass).toBe(true);

		const sb = toolSchemaBudgetTokens({
			contextWindow: 128_000,
			inputCeilingTokens: 100_000,
			settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: Number.NaN },
			systemPromptTokens: -50_000,
		});
		expect(Number.isFinite(sb) && sb <= 100_000).toBe(true);

		const pb = computePromptTokenBudget({
			contextWindow: 128_000,
			envMaxPromptTokens: Number.NaN,
			envResponseRatio: Number.NaN,
		});
		expect(Number.isFinite(pb.maxPromptTokens) && Number.isFinite(pb.responseReserveTokens)).toBe(true);

		const thr = getCompactionHeadroomThreshold(128_000, {
			enabled: true,
			reserveTokens: 16_384,
			keepRecentTokens: 20_000,
			reservedToolResultTokens: Number.NaN,
		});
		const hyst = compactionHysteresisConfigFor(128_000, {
			enabled: true,
			reserveTokens: 16_384,
			keepRecentTokens: 20_000,
			rearmRatio: Number.NaN,
			emergencyRatio: Number.NaN,
		});
		expect(thr && Number.isFinite(thr.triggerTokens)).toBe(true);
		expect(hyst && Number.isFinite(hyst.rearmRatio) && Number.isFinite(hyst.emergencyRatio)).toBe(true);
	});
});
