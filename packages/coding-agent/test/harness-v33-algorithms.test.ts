import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CONTEXT_FOLDING_ENV,
	ContextFoldingManager,
	foldMessageSpan,
	formatFoldedReceipt,
	isContextFoldingEnabled,
} from "../src/core/context-folding.ts";
import { createContextFoldingExtension, HARNESS_CONTEXT_FOLD_EVENT } from "../src/core/context-folding-extension.ts";
import { collectHarnessDoctorReport } from "../src/core/harness-doctor.ts";
import { resolveExtendedHarnessFlagEnv } from "../src/core/harness-flag-extended.ts";
import {
	applyHashlineEdits,
	computeLineHash,
	formatHashlinedLines,
	HASHLINE_EDIT_ENV,
	isHashlineEditEnabled,
} from "../src/core/hashline-edit.ts";
import { createHashlineEditExtension, HARNESS_HASHLINE_ANNOTATED_EVENT } from "../src/core/hashline-edit-extension.ts";
import { createRepoMapExtension, HARNESS_REPO_MAP_EVENT } from "../src/core/repo-map-extension.ts";
import { buildRepoMap, extractFileSymbols, isRepoMapEnabled, REPO_MAP_ENV } from "../src/core/repo-map-pagerank.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Harness v3.3 algorithms (RepoMap PageRank, Context Folding, Hashline Edit)", () => {
	it("ranks referenced files above noise via Personalized PageRank, fits token budget, skips symlinks, and stays G0-inert", () => {
		expect(isRepoMapEnabled({})).toBe(false);
		expect(isRepoMapEnabled({ [REPO_MAP_ENV]: "1" })).toBe(true);
		expect(isRepoMapEnabled({ OMK_HARNESS_V32: "1" })).toBe(true);
		expect(isRepoMapEnabled({ OMK_HARNESS_V32: "1", [REPO_MAP_ENV]: "0" })).toBe(false);

		const on = vi.fn();
		createRepoMapExtension({ env: {} })({ on } as never);
		expect(on).not.toHaveBeenCalled();

		const outer = makeTempDir("omk-repomap-out-");
		const ws = makeTempDir("omk-repomap-ws-");
		mkdirSync(join(ws, "src"), { recursive: true });
		mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(outer, "secret.ts"), "export function leakedOutside() { return 1; }\n", "utf8");
		symlinkSync(outer, join(ws, "src", "escape_dir"));
		writeFileSync(join(ws, "node_modules", "pkg", "index.ts"), "export function ignoredDep() {}\n", "utf8");

		writeFileSync(
			join(ws, "src", "engine.ts"),
			[
				"export interface LedgerEntry { readonly id: string; }",
				"export function evaluateLedger(entry: LedgerEntry): number { return entry.id.length; }",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(ws, "src", "handler.ts"),
			[
				'import { evaluateLedger, type LedgerEntry } from "./engine.ts";',
				"export function handleRequest(e: LedgerEntry): number { return evaluateLedger(e); }",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(ws, "src", "py_mod.py"),
			"class Planner:\n    pass\n\ndef plan_steps():\n    return []\n",
			"utf8",
		);
		writeFileSync(
			join(ws, "src", "rs_mod.rs"),
			"pub struct KernelState {}\npub fn verify_step() -> bool { true }\n",
			"utf8",
		);
		writeFileSync(join(ws, "src", "go_mod.go"), "package main\ntype Runner struct{}\nfunc RunTask() {}\n", "utf8");

		const map = buildRepoMap(ws, { activeFiles: ["src/handler.ts"], tokenBudget: 240 });
		expect(map.filesScanned).toBe(5);
		expect(map.estimatedTokens).toBeLessThanOrEqual(240);
		expect(map.markdown).not.toContain("leakedOutside");
		expect(map.markdown).not.toContain("ignoredDep");

		const rankSum = map.entries.reduce((acc, e) => acc + e.rank, 0);
		expect(rankSum).toBeCloseTo(1, 5);
		const engineRank = map.entries.find((e) => e.relPath === "src/engine.ts")!.rank;
		const goRank = map.entries.find((e) => e.relPath === "src/go_mod.go")!.rank;
		expect(engineRank).toBeGreaterThan(goRank);

		expect(extractFileSymbols("a.py", "def alpha():\n  pass\n").defs.map((d) => d.name)).toEqual(["alpha"]);
		expect(extractFileSymbols("a.rs", "pub struct Boxed {}\npub fn run() {}\n").defs.map((d) => d.name)).toEqual([
			"Boxed",
			"run",
		]);
		expect(
			extractFileSymbols("a.go", "type Engine struct{}\nfunc (e *Engine) Start() {}\n").defs.map((d) => d.name),
		).toEqual(["Engine", "Start"]);

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const emit = vi.fn();
		createRepoMapExtension({ env: { [REPO_MAP_ENV]: "1" }, repoMapOptions: { tokenBudget: 240 } })({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
			events: { emit },
		} as never);
		handlers.get("tool_call")!({ toolName: "read", input: { path: "src/handler.ts" } }, { cwd: ws });
		const startRes = handlers.get("before_agent_start")!({ systemPrompt: "BASE_PREFIX" }, { cwd: ws }) as {
			systemPrompt: string;
		};
		expect(startRes.systemPrompt.startsWith("BASE_PREFIX")).toBe(true);
		expect(startRes.systemPrompt).toContain("src/engine.ts");
		expect(emit).toHaveBeenCalledWith(HARNESS_REPO_MAP_EVENT, expect.objectContaining({ filesScanned: 5 }));
	});

	it("manages context folding branch lifecycle, caps depth/summary tokens, auto-aborts orphans, and preserves pinned invariants", () => {
		expect(isContextFoldingEnabled({})).toBe(false);
		expect(isContextFoldingEnabled({ [CONTEXT_FOLDING_ENV]: "1" })).toBe(true);
		expect(isContextFoldingEnabled({ OMK_HARNESS_V32: "1" })).toBe(true);
		expect(isContextFoldingEnabled({ OMK_HARNESS_V32: "1", [CONTEXT_FOLDING_ENV]: "0" })).toBe(false);

		const mgr = new ContextFoldingManager({ maxDepth: 2, maxSummaryTokens: 200 });
		const root = mgr.beginBranch({ label: "debug-flaky", goal: "isolate timeout" });
		const child = mgr.beginBranch({ label: "inspect-lock", goal: "check lockfile", parentId: root });
		expect(() => mgr.beginBranch({ label: "too-deep", goal: "overflow", parentId: child })).toThrow(
			/max nesting depth/,
		);

		mgr.recordStep(root, {
			toolName: "grep",
			summary: "found retry loop",
			touchedFiles: ["src/retry.ts", "bad\0file"],
			errorSignature: "ETIMEDOUT",
			rawTokens: 2500,
		});
		const receipt = mgr.foldBranch(root, {
			outcome: "resolved",
			conclusion: "Increased retry deadline check ".repeat(80),
			citations: ["src/retry.ts:88"],
		});
		expect(mgr.getBranchState(root)).toBe("folded");
		expect(mgr.getBranchState(child)).toBe("aborted");
		expect(receipt.summaryTokens).toBeLessThanOrEqual(200);
		expect(receipt.tokensSaved).toBeGreaterThan(2000);
		expect(receipt.touchedFiles).toEqual(["src/retry.ts"]);
		expect(receipt.activeErrorSignatures).toEqual(["ETIMEDOUT"]);
		expect(formatFoldedReceipt(receipt)).toContain(receipt.receiptSha256.slice(0, 12));

		const dead = mgr.beginBranch({ label: "try-regex", goal: "parse ast" });
		mgr.abortBranch(dead, "nested generics unsupported");
		expect(mgr.hasAbortedFingerprint("try-regex", "nested generics unsupported")).toBe(true);
		expect(() => mgr.recordStep(dead, { toolName: "read", summary: "late", rawTokens: 10 })).toThrow(/closed/);

		const msgs = [
			{ role: "system", content: "CORE SYSTEM" },
			{ role: "assistant", content: "noise 1" },
			{ role: "user", content: "GOAL LOCK", pinned: true },
			{ role: "assistant", content: "noise 2" },
			{ role: "user", content: "final" },
		];
		const collapsed = foldMessageSpan(msgs, 1, 3, receipt);
		expect(collapsed.map((m) => m.content)).toEqual([
			"CORE SYSTEM",
			"GOAL LOCK",
			formatFoldedReceipt(receipt),
			"final",
		]);
	});

	it("applies hash-anchored multi-hunk edits atomically with unique relocation, EOL preservation, and ambiguity fail-closed", () => {
		expect(isHashlineEditEnabled({})).toBe(false);
		expect(isHashlineEditEnabled({ [HASHLINE_EDIT_ENV]: "1" })).toBe(true);
		expect(isHashlineEditEnabled({ OMK_HARNESS_V32: "1" })).toBe(true);
		expect(isHashlineEditEnabled({ OMK_HARNESS_V32: "1", [HASHLINE_EDIT_ENV]: "0" })).toBe(false);

		const crlfSrc = [
			"const a = 1;",
			"const dup = 0;",
			"const mid = 2;",
			"const dup = 0;",
			"export const end = 3;",
			"",
		].join("\r\n");
		const formatted = formatHashlinedLines(crlfSrc);
		expect(formatted).toContain(`1:${computeLineHash("const a = 1;")}| const a = 1;`);

		// Multi-hunk bottom-up + unique relocation + CRLF preservation
		const res = applyHashlineEdits(crlfSrc, [
			{ op: "replace", anchor: { line: 1, hash: computeLineHash("const a = 1;") }, newLines: ["const a = 10;"] },
			{
				op: "insert_after",
				anchor: { line: 3, hash: computeLineHash("export const end = 3;") }, // drifted by 2 lines, unique!
				newLines: ["export const extra = 4;"],
			},
		]);
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.eol).toBe("\r\n");
			expect(res.relocatedCount).toBe(1);
			expect(res.content).toBe(
				[
					"const a = 10;",
					"const dup = 0;",
					"const mid = 2;",
					"const dup = 0;",
					"export const end = 3;",
					"export const extra = 4;",
					"",
				].join("\r\n"),
			);
		}

		// Ambiguous relocated hash fails closed with candidates
		const ambig = applyHashlineEdits(crlfSrc, [
			{ op: "delete", anchor: { line: 3, hash: computeLineHash("const dup = 0;") } },
		]);
		expect(ambig.ok).toBe(false);
		if (!ambig.ok) {
			expect(ambig.error).toContain("Ambiguous");
			expect(ambig.nearestCandidates).toHaveLength(2);
		}

		// Overlapping spans rejected atomically
		const overlap = applyHashlineEdits(crlfSrc, [
			{
				op: "replace",
				anchor: { line: 1, hash: computeLineHash("const a = 1;") },
				endAnchor: { line: 3, hash: computeLineHash("const mid = 2;") },
				newLines: ["x"],
			},
			{ op: "delete", anchor: { line: 2, hash: computeLineHash("const dup = 0;") } },
		]);
		expect(overlap.ok).toBe(false);
		if (!overlap.ok) expect(overlap.error).toContain("Overlapping");
	});

	it("closes Wave 3.5 security/safety findings: backslash path escape, absolute activeFiles, locked endAnchor, EOF shrink, error-first folding, surrogate cut, live extensions, and global false overrides", () => {
		// 1. Backslash filename path traversal blocked + absolute activeFiles seeds PageRank properly
		const outer = makeTempDir("omk-w35-out-");
		const ws = makeTempDir("omk-w35-ws-");
		mkdirSync(join(ws, "src"), { recursive: true });
		writeFileSync(join(outer, "pwn.ts"), "export function escapedPwn() { return 1; }\n", "utf8");
		writeFileSync(join(ws, "a\\..\\..\\pwn.ts"), "export const decoy = 1;\n", "utf8");
		writeFileSync(join(ws, "src", "core.ts"), "export function coreAlpha() { return 1; }\n", "utf8");
		writeFileSync(
			join(ws, "src", "app.ts"),
			'import { coreAlpha } from "./core.ts";\nexport function appMain() { return coreAlpha(); }\n',
			"utf8",
		);
		writeFileSync(join(ws, "src", "other.ts"), "export function otherFn() { return 2; }\n", "utf8");
		const mapAbs = buildRepoMap(ws, { activeFiles: [join(ws, "src", "app.ts")], tokenBudget: 256 });
		expect(mapAbs.markdown).not.toContain("escapedPwn");
		expect(mapAbs.entries.some((e) => e.relPath.includes("\\"))).toBe(false);
		const coreRank = mapAbs.entries.find((e) => e.relPath === "src/core.ts")!.rank;
		const otherRank = mapAbs.entries.find((e) => e.relPath === "src/other.ts")!.rank;
		expect(coreRank).toBeGreaterThan(otherRank);

		// 2. Hashline locked endAnchor prevents silent destructive range expansion + EOF shrink relocates cleanly
		const lines = [
			"const start = 1;",
			"const secondEdited = 999;",
			"const keep1 = 1;",
			"const keep2 = 2;",
			"const originalSecond = 2;", // same hash further down — MUST NOT silently expand delete from 2 lines to 5 lines!
		].join("\n");
		const expanded = applyHashlineEdits(lines, [
			{
				op: "delete",
				anchor: { line: 1, hash: computeLineHash("const start = 1;") },
				endAnchor: { line: 2, hash: computeLineHash("const originalSecond = 2;") },
			},
		]);
		expect(expanded.ok).toBe(false);
		if (!expanded.ok) expect(expanded.error).toContain("End anchor mismatch");

		const eofShrink = applyHashlineEdits(["const a = 1;", "export const tail = 7;"].join("\n"), [
			{
				op: "replace",
				anchor: { line: 5, hash: computeLineHash("export const tail = 7;") },
				newLines: ["export const tail = 8;"],
			},
		]);
		expect(eofShrink.ok).toBe(true);
		if (eofShrink.ok) expect(eofShrink.content).toContain("export const tail = 8;");

		// 3. Context folding honors custom maxSummaryTokens in foldMessageSpan, prioritizes active errors, and avoids surrogate splits
		const mgr = new ContextFoldingManager({ maxSummaryTokens: 96 });
		const b = mgr.beginBranch({ label: "emoji-branch", goal: "test truncation" });
		mgr.recordStep(b, {
			toolName: "bash",
			summary: "failed",
			touchedFiles: ["   ", "src/x.ts"],
			errorSignature: "CRITICAL_ERR_SIG",
			rawTokens: 900,
		});
		const receipt = mgr.foldBranch(b, { outcome: "blocked", conclusion: `😀🚀 ${"detail ".repeat(120)}` });
		const formatted = formatFoldedReceipt(receipt);
		expect(formatted).toContain("CRITICAL_ERR_SIG");
		expect(receipt.touchedFiles).toEqual(["src/x.ts"]);
		// Ensure no lone high surrogate at end before "..."
		const beforeDots = formatted.endsWith("...") ? formatted.slice(0, -3) : formatted;
		const lastCode = beforeDots.charCodeAt(beforeDots.length - 1);
		expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);

		// 4. Live Context Folding + Hashline Edit extensions stay G0-inert when off and work when enabled
		const noop = vi.fn();
		createContextFoldingExtension({ env: {} })({ on: noop, registerCommand: noop } as never);
		createHashlineEditExtension({ env: {} })({ on: noop } as never);
		expect(noop).not.toHaveBeenCalled();

		const foldEvents: Array<[string, unknown]> = [];
		const foldHandlers = new Map<string, (e: unknown) => unknown>();
		const foldCommands = new Map<string, (args: string) => void>();
		createContextFoldingExtension({ env: { [CONTEXT_FOLDING_ENV]: "1" } })({
			on: (name: string, fn: (e: unknown) => unknown) => foldHandlers.set(name, fn),
			registerCommand: (name: string, spec: { handler: (args: string) => void }) =>
				foldCommands.set(name, spec.handler),
			events: { emit: (ev: string, p: unknown) => foldEvents.push([ev, p]) },
			appendEntry: () => undefined,
		} as never);
		foldHandlers.get("tool_result")!({
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "x".repeat(400) }],
		});
		foldCommands.get("fold")!("Summarized auth trace");
		expect(foldEvents[0]?.[0]).toBe(HARNESS_CONTEXT_FOLD_EVENT);

		const hlEvents: Array<[string, unknown]> = [];
		const hlHandlers = new Map<string, (e: unknown) => unknown>();
		createHashlineEditExtension({ env: { [HASHLINE_EDIT_ENV]: "1" } })({
			on: (name: string, fn: (e: unknown) => unknown) => hlHandlers.set(name, fn),
			events: { emit: (ev: string, p: unknown) => hlEvents.push([ev, p]) },
		} as never);
		const hlOut = hlHandlers.get("tool_result")!({
			toolCallId: "r1",
			toolName: "read",
			isError: false,
			input: { offset: 10 },
			content: [{ type: "text", text: "const x = 1;\n" }],
		}) as { content: Array<{ text: string }> };
		expect(hlOut.content[0].text).toBe(`10:${computeLineHash("const x = 1;")}| const x = 1;`);
		expect(hlEvents[0]?.[0]).toBe(HARNESS_HASHLINE_ANNOTATED_EVENT);

		// 5. Global settings explicit false overrides bundle true + OMK_BASH_READONLY_CLAIMS expands under OMK_HARNESS_V32
		const derived = resolveExtendedHarnessFlagEnv({ harnessV32: true, repoMap: false }, {});
		expect(derived.OMK_HARNESS_V32).toBe("1");
		expect(derived.OMK_REPO_MAP).toBe("0");
		expect(isRepoMapEnabled(derived)).toBe(false);
		const doctor = collectHarnessDoctorReport({
			env: { OMK_HARNESS_V32: "1", OMK_TOOL_SCHEDULER: "waves-v1" },
		});
		expect(doctor.optIns.find((o) => o.envVar === "OMK_BASH_READONLY_CLAIMS")?.enabled).toBe(true);
		expect(doctor.warnings.some((w) => w.code === "bash_readonly_claims_with_waves_v1")).toBe(true);
	});
});
