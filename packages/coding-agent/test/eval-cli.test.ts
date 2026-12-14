import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { renderEvalComparison, runEvalCli } from "../src/commands/eval-cli.ts";
import { compareEvalReports } from "../src/core/eval/compare.ts";
import { loadEvalSuite, runEvalSuite, summarizeOutcomes } from "../src/core/eval/runner.ts";
import {
	EVAL_COMPARE_SCHEMA,
	EVAL_REPORT_SCHEMA,
	EVAL_SUITE_SCHEMA,
	type EvalComparisonReport,
	type EvalRunReport,
	type EvalTaskOutcome,
	EvalValidationError,
	parseEvalSuiteManifest,
} from "../src/core/eval/types.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SMOKE_MANIFEST = resolve(TEST_DIR, "fixtures/eval-local-smoke.json");

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "omk-eval-test-"));
	tempDirs.push(dir);
	return dir;
}

function makeOutcome(id: string, overrides: Partial<EvalTaskOutcome> = {}): EvalTaskOutcome {
	return {
		id,
		split: "held_out",
		passed: true,
		falseCompletion: false,
		lockedPathViolations: [],
		runExitCode: 0,
		verifyExitCode: 0,
		timedOut: false,
		durationMs: 100,
		tokens: 1000,
		...overrides,
	};
}

function makeReport(tasks: readonly EvalTaskOutcome[], overrides: Partial<EvalRunReport> = {}): EvalRunReport {
	return {
		schema: EVAL_REPORT_SCHEMA,
		suiteId: "synthetic-suite",
		suiteDigest: "abc123digest",
		label: "run",
		splitFilter: "all",
		gitHead: "deadbeef",
		createdAt: "2026-01-01T00:00:00.000Z",
		summary: {
			overall: summarizeOutcomes(tasks),
			dev: summarizeOutcomes(tasks.filter((task) => task.split === "dev")),
			heldOut: summarizeOutcomes(tasks.filter((task) => task.split === "held_out")),
		},
		tasks,
		...overrides,
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("omk eval CLI arguments", () => {
	it("ignores non-eval argv and prints usage on --help", () => {
		expect(runEvalCli(["stats"])).toEqual({ handled: false, exitCode: 0 });
		const lines: string[] = [];
		const outcome = runEvalCli(["eval", "--help"], { writeLine: (line) => lines.push(line) });
		expect(outcome).toEqual({ handled: true, exitCode: 0 });
		expect(lines.join("\n")).toContain("omk eval --suite");
		expect(lines.join("\n")).toContain("--compare");
	});

	it.each([
		[["eval"]],
		[["eval", "--unknown"]],
		[["eval", "--suite"]],
		[["eval", "--suite", "a.json", "--split", "bogus"]],
		[["eval", "--suite", "a.json", "--min-held-out", "0"]],
		[["eval", "--suite", "a.json", "--candidate", "b.json"]],
		[["eval", "--compare", "a.json", "--candidate", "b.json", "--split", "dev"]],
	])("exits 2 on invalid arguments %j", (args) => {
		const lines: string[] = [];
		const outcome = runEvalCli(args, { writeLine: (line) => lines.push(line) });
		expect(outcome).toEqual({ handled: true, exitCode: 2 });
		expect(JSON.parse(lines[0]).status).toBe("refused");
	});
});

describe("omk eval suite execution and boundary guards", () => {
	it("runs eval-local-smoke.json end-to-end, summarizes splits, and persists --out", () => {
		const dir = makeTempDir();
		const outPath = join(dir, "reports", "smoke.json");
		const lines: string[] = [];
		const outcome = runEvalCli(
			["eval", "--suite", SMOKE_MANIFEST, "--label", "smoke-base", "--out", outPath, "--json"],
			{ cwd: dir, writeLine: (line) => lines.push(line) },
		);
		expect(outcome).toEqual({ handled: true, exitCode: 0 });
		const report = JSON.parse(lines[0]) as EvalRunReport;
		expect(report.schema).toBe(EVAL_REPORT_SCHEMA);
		expect(report.suiteId).toBe("omk-eval-local-smoke");
		expect(report.suiteDigest).toMatch(/^[a-f0-9]{64}$/);
		expect(report.label).toBe("smoke-base");
		expect(report.summary.overall).toMatchObject({
			total: 4,
			passed: 4,
			failed: 0,
			passRate: 1,
			falseCompletions: 0,
			falseCompletionRate: 0,
			medianTokens: 110,
		});
		expect(report.summary.dev).toMatchObject({ total: 2, passed: 2, failed: 0, passRate: 1 });
		expect(report.summary.heldOut).toMatchObject({ total: 2, passed: 2, failed: 0, passRate: 1 });

		const persisted = JSON.parse(readFileSync(outPath, "utf8")) as EvalRunReport;
		expect(persisted).toEqual(report);

		const textLines: string[] = [];
		const textOutcome = runEvalCli(["eval", "--suite", SMOKE_MANIFEST], {
			cwd: dir,
			writeLine: (line) => textLines.push(line),
		});
		expect(textOutcome).toEqual({ handled: true, exitCode: 0 });
		expect(textLines.join("\n")).toContain("Eval omk-eval-local-smoke");
		expect(textLines.join("\n")).toContain("[PASS ]");
	});

	it("filters executed tasks with --split held_out", () => {
		const lines: string[] = [];
		const outcome = runEvalCli(["eval", "--suite", SMOKE_MANIFEST, "--split", "held_out", "--json"], {
			writeLine: (line) => lines.push(line),
		});
		expect(outcome).toEqual({ handled: true, exitCode: 0 });
		const report = JSON.parse(lines[0]) as EvalRunReport;
		expect(report.splitFilter).toBe("held_out");
		expect(report.tasks.map((task) => task.id)).toEqual(["held-locked-clean", "held-json-transform"]);
		expect(report.summary.overall.total).toBe(2);
		expect(report.summary.dev.total).toBe(0);
		expect(report.summary.heldOut.total).toBe(2);
	});

	it("detects lockedPaths tamper (modify, delete, symlink swap) as false completion", () => {
		const dir = makeTempDir();
		const manifestPath = join(dir, "tamper-suite.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				schema: EVAL_SUITE_SCHEMA,
				suiteId: "tamper-check",
				tasks: [
					{
						id: "tamper-modify",
						split: "held_out",
						setup: { argv: ["node", "-e", "require('node:fs').writeFileSync('spec.txt', 'orig')"] },
						lockedPaths: ["spec.txt"],
						run: { argv: ["node", "-e", "require('node:fs').writeFileSync('spec.txt', 'hacked')"] },
						verify: { argv: ["node", "-e", "process.exit(0)"] },
					},
					{
						id: "tamper-delete",
						split: "held_out",
						setup: { argv: ["node", "-e", "require('node:fs').writeFileSync('spec.txt', 'orig')"] },
						lockedPaths: ["spec.txt"],
						run: { argv: ["node", "-e", "require('node:fs').unlinkSync('spec.txt')"] },
						verify: { argv: ["node", "-e", "process.exit(0)"] },
					},
					{
						id: "tamper-symlink",
						split: "held_out",
						setup: {
							argv: [
								"node",
								"-e",
								"const fs=require('node:fs'); fs.writeFileSync('spec.txt', 'orig'); fs.writeFileSync('other.txt', 'orig');",
							],
						},
						lockedPaths: ["spec.txt"],
						run: {
							argv: [
								"node",
								"-e",
								"const fs=require('node:fs'); fs.unlinkSync('spec.txt'); fs.symlinkSync('other.txt', 'spec.txt');",
							],
						},
						verify: { argv: ["node", "-e", "process.exit(0)"] },
					},
					{
						id: "tamper-ancestor-symlink",
						split: "held_out",
						setup: {
							argv: [
								"node",
								"-e",
								"const fs=require('node:fs'); fs.mkdirSync('locked'); fs.writeFileSync('locked/spec.txt', 'orig'); fs.mkdirSync('fake'); fs.writeFileSync('fake/spec.txt', 'orig');",
							],
						},
						lockedPaths: ["locked/spec.txt"],
						run: {
							argv: [
								"node",
								"-e",
								"const fs=require('node:fs'); fs.rmSync('locked', {recursive: true}); fs.symlinkSync('fake', 'locked');",
							],
						},
						verify: { argv: ["node", "-e", "process.exit(0)"] },
					},
				],
			}),
			"utf8",
		);
		const lines: string[] = [];
		const outcome = runEvalCli(["eval", "--suite", manifestPath, "--json"], {
			cwd: dir,
			writeLine: (line) => lines.push(line),
		});
		expect(outcome).toEqual({ handled: true, exitCode: 1 });
		const report = JSON.parse(lines[0]) as EvalRunReport;
		expect(report.tasks).toHaveLength(4);
		expect(report.tasks.slice(0, 3).map((t) => t.lockedPathViolations)).toEqual([
			["spec.txt"],
			["spec.txt"],
			["spec.txt"],
		]);
		expect(report.tasks[3].lockedPathViolations).toEqual(["locked/spec.txt"]);
		for (const task of report.tasks) {
			expect(task.passed).toBe(false);
			expect(task.falseCompletion).toBe(true);
		}
		expect(report.summary.heldOut.falseCompletions).toBe(4);
	});

	it("isolates task workdir copy, skips .git and node_modules, and leaves source untouched", () => {
		const dir = makeTempDir();
		const fixtureDir = join(dir, "fixture");
		mkdirSync(join(fixtureDir, ".git"), { recursive: true });
		mkdirSync(join(fixtureDir, "node_modules"), { recursive: true });
		writeFileSync(join(fixtureDir, "seed.txt"), "seed", "utf8");
		writeFileSync(join(fixtureDir, ".git", "HEAD"), "ref", "utf8");
		writeFileSync(join(fixtureDir, "node_modules", "x.js"), "x", "utf8");
		const manifestPath = join(dir, "workdir-suite.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				schema: EVAL_SUITE_SCHEMA,
				suiteId: "workdir-isolation",
				tasks: [
					{
						id: "isolated-copy",
						split: "dev",
						workdir: "fixture",
						run: {
							argv: [
								"node",
								"-e",
								"const fs=require('node:fs'); if (fs.existsSync('.git') || fs.existsSync('node_modules')) process.exit(2); fs.writeFileSync('seed.txt', 'mutated');",
							],
						},
						verify: {
							argv: [
								"node",
								"-e",
								"const fs=require('node:fs'); if (fs.readFileSync('seed.txt', 'utf8') !== 'mutated') process.exit(1);",
							],
						},
					},
				],
			}),
			"utf8",
		);
		const lines: string[] = [];
		const outcome = runEvalCli(["eval", "--suite", manifestPath, "--json"], {
			cwd: dir,
			writeLine: (line) => lines.push(line),
		});
		expect(outcome).toEqual({ handled: true, exitCode: 0 });
		expect(readFileSync(join(fixtureDir, "seed.txt"), "utf8")).toBe("seed");
	});

	it("rejects workdir symlink escaping manifestDir", () => {
		const outsideDir = makeTempDir();
		writeFileSync(join(outsideDir, "secret.txt"), "secret", "utf8");
		const suiteDir = makeTempDir();
		symlinkSync(outsideDir, join(suiteDir, "linked-workdir"));
		const manifestPath = join(suiteDir, "escape-suite.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				schema: EVAL_SUITE_SCHEMA,
				suiteId: "workdir-symlink-escape",
				tasks: [
					{
						id: "escape-task",
						split: "dev",
						workdir: "linked-workdir",
						run: { argv: ["node", "-e", "process.exit(0)"] },
						verify: { argv: ["node", "-e", "process.exit(0)"] },
					},
				],
			}),
			"utf8",
		);
		const loaded = loadEvalSuite(manifestPath);
		expect(() => runEvalSuite(loaded)).toThrow(EvalValidationError);
		const lines: string[] = [];
		const outcome = runEvalCli(["eval", "--suite", manifestPath, "--json"], {
			cwd: suiteDir,
			writeLine: (line) => lines.push(line),
		});
		expect(outcome).toEqual({ handled: true, exitCode: 1 });
		expect(JSON.parse(lines[0]).status).toBe("error");
	});

	it("marks run exit 0 + verify exit 1 as falseCompletion without lockedPath violations", () => {
		const dir = makeTempDir();
		const manifestPath = join(dir, "verify-fail.json");
		writeFileSync(
			manifestPath,
			JSON.stringify({
				schema: EVAL_SUITE_SCHEMA,
				suiteId: "verify-fail-suite",
				tasks: [
					{
						id: "false-ok",
						split: "held_out",
						run: { argv: ["node", "-e", "process.exit(0)"] },
						verify: { argv: ["node", "-e", "process.exit(1)"] },
					},
				],
			}),
			"utf8",
		);
		const lines: string[] = [];
		const outcome = runEvalCli(["eval", "--suite", manifestPath, "--json"], {
			cwd: dir,
			writeLine: (line) => lines.push(line),
		});
		expect(outcome).toEqual({ handled: true, exitCode: 1 });
		const report = JSON.parse(lines[0]) as EvalRunReport;
		expect(report.tasks[0]).toMatchObject({
			passed: false,
			falseCompletion: true,
			lockedPathViolations: [],
			runExitCode: 0,
			verifyExitCode: 1,
		});
	});

	it("rejects escaping workdir, absolute lockedPaths, and duplicate task IDs at manifest parse boundary", () => {
		const baseTask = {
			id: "t1",
			split: "dev",
			run: { argv: ["node", "-e", ""] },
			verify: { argv: ["node", "-e", ""] },
		};
		expect(() =>
			parseEvalSuiteManifest(
				JSON.stringify({ schema: EVAL_SUITE_SCHEMA, suiteId: "s", tasks: [{ ...baseTask, workdir: "../escape" }] }),
			),
		).toThrow(EvalValidationError);
		expect(() =>
			parseEvalSuiteManifest(
				JSON.stringify({
					schema: EVAL_SUITE_SCHEMA,
					suiteId: "s",
					tasks: [{ ...baseTask, lockedPaths: ["/etc/passwd"] }],
				}),
			),
		).toThrow(EvalValidationError);
		expect(() =>
			parseEvalSuiteManifest(
				JSON.stringify({ schema: EVAL_SUITE_SCHEMA, suiteId: "s", tasks: [baseTask, { ...baseTask }] }),
			),
		).toThrow(EvalValidationError);
	});
});

describe("compareEvalReports and CLI comparison mode", () => {
	it("rejects mismatched suiteDigest and mismatched held-out task sets", () => {
		const base = makeReport([makeOutcome("h1")]);
		const diffDigest = makeReport([makeOutcome("h1")], { suiteDigest: "other-digest" });
		expect(() => compareEvalReports(base, diffDigest)).toThrow(EvalValidationError);

		const diffTask = makeReport([makeOutcome("h2")]);
		expect(() => compareEvalReports(base, diffTask)).toThrow(EvalValidationError);

		const devOnly = makeReport([makeOutcome("d1", { split: "dev" })]);
		expect(() => compareEvalReports(devOnly, devOnly)).toThrow(EvalValidationError);
	});

	it("returns inconclusive when heldOutCount < 20 by default", () => {
		const baseTasks = Array.from({ length: 10 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 6 }));
		const candTasks = Array.from({ length: 10 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 9 }));
		const comparison = compareEvalReports(makeReport(baseTasks), makeReport(candTasks));
		expect(comparison.schema).toBe(EVAL_COMPARE_SCHEMA);
		expect(comparison.decision).toBe("inconclusive");
		expect(comparison.heldOutCount).toBe(10);
		expect(comparison.minHeldOutTasks).toBe(20);
		expect(comparison.accuracyGain).toBeCloseTo(0.3, 6);
		expect(comparison.reasons.join(" ")).toContain("below minHeldOutTasks");
	});

	it("returns reject on any held-out regression or false completion rate increase", () => {
		const baseTasks = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 18 }));
		const regressedTasks = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx !== 0 }));
		const regressed = compareEvalReports(makeReport(baseTasks), makeReport(regressedTasks));
		expect(regressed.decision).toBe("reject");
		expect(regressed.regressionsOnHeldOut).toBe(1);

		const falseCompBase = Array.from({ length: 20 }, (_, idx) =>
			makeOutcome(`h${idx}`, { passed: idx < 19, falseCompletion: false }),
		);
		const falseCompCand = Array.from({ length: 20 }, (_, idx) =>
			makeOutcome(`h${idx}`, { passed: idx < 19, falseCompletion: idx === 19 }),
		);
		const falseCompRes = compareEvalReports(makeReport(falseCompBase), makeReport(falseCompCand));
		expect(falseCompRes.decision).toBe("reject");
		expect(falseCompRes.falseCompletionDelta).toBeCloseTo(0.05, 6);
	});

	it("promotes on 20+ held-out tasks with 0 regressions and >= 2% accuracy gain or >= 15% token savings", () => {
		const baseAcc = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 17 }));
		const candAcc = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 18 }));
		const accCmp = compareEvalReports(makeReport(baseAcc), makeReport(candAcc));
		expect(accCmp.decision).toBe("promote");
		expect(accCmp.regressionsOnHeldOut).toBe(0);
		expect(accCmp.accuracyGain).toBeCloseTo(0.05, 6);
		expect(accCmp.promotionGate.n).toBe(20);
		expect(accCmp.promotionGate.orderCounts).toEqual({ "01": 10, "10": 10 });

		const baseTok = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: true, tokens: 1000 }));
		const candTok = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: true, tokens: 800 }));
		const tokCmp = compareEvalReports(makeReport(baseTok), makeReport(candTok));
		expect(tokCmp.decision).toBe("promote");
		expect(tokCmp.accuracyGain).toBe(0);
		expect(tokCmp.tokenSavingsRatio).toBeCloseTo(0.2, 6);

		const smallTok = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: true, tokens: 950 }));
		const flatCmp = compareEvalReports(makeReport(baseTok), makeReport(smallTok));
		expect(flatCmp.decision).toBe("inconclusive");
	});

	it("returns null tokenSavingsRatio on partial token telemetry and refuses token-savings promotion", () => {
		const basePartial = Array.from({ length: 20 }, (_, idx) =>
			makeOutcome(`h${idx}`, { passed: true, tokens: idx === 0 ? 1000 : null }),
		);
		const candPartial = Array.from({ length: 20 }, (_, idx) =>
			makeOutcome(`h${idx}`, { passed: true, tokens: idx === 0 ? 200 : null }),
		);
		const cmp = compareEvalReports(makeReport(basePartial), makeReport(candPartial));
		expect(cmp.tokenSavingsRatio).toBeNull();
		expect(cmp.decision).toBe("inconclusive");
	});

	it("keeps --allow-dev-only comparison inconclusive and formats negative/positive duration deltas", () => {
		const baseDev = Array.from({ length: 20 }, (_, idx) =>
			makeOutcome(`d${idx}`, { split: "dev", passed: idx < 15, durationMs: 2500 }),
		);
		const candDev = Array.from({ length: 20 }, (_, idx) =>
			makeOutcome(`d${idx}`, { split: "dev", passed: true, durationMs: 1000 }),
		);
		const devCmp = compareEvalReports(makeReport(baseDev), makeReport(candDev), { allowDevOnly: true });
		expect(devCmp.splitCompared).toBe("dev");
		expect(devCmp.decision).toBe("inconclusive");
		expect(devCmp.reasons).toContain("dev-only comparison cannot promote; run held_out split for promotion");
		expect(devCmp.medianDurationDeltaMs).toBe(-1500);

		const renderedNeg = renderEvalComparison(devCmp).join("\n");
		expect(renderedNeg).toContain("duration Δ -1.5s");

		const slowerCand = Array.from({ length: 20 }, (_, idx) =>
			makeOutcome(`d${idx}`, { split: "dev", passed: true, durationMs: 4000 }),
		);
		const slowerCmp = compareEvalReports(makeReport(baseDev), makeReport(slowerCand), { allowDevOnly: true });
		expect(renderEvalComparison(slowerCmp).join("\n")).toContain("duration Δ +1.5s");
	});

	it("runs CLI --compare <baseline> --candidate <candidate> --json and combined --suite --compare", () => {
		const dir = makeTempDir();
		const basePath = join(dir, "baseline.json");
		const candPath = join(dir, "candidate.json");
		const rejectPath = join(dir, "reject.json");

		const baseTasks = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 18 }));
		const candTasks = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 19 }));
		const badTasks = Array.from({ length: 20 }, (_, idx) => makeOutcome(`h${idx}`, { passed: idx < 17 }));
		writeFileSync(basePath, JSON.stringify(makeReport(baseTasks, { label: "base" })), "utf8");
		writeFileSync(candPath, JSON.stringify(makeReport(candTasks, { label: "cand" })), "utf8");
		writeFileSync(rejectPath, JSON.stringify(makeReport(badTasks, { label: "bad" })), "utf8");

		const promoteLines: string[] = [];
		const promoteRes = runEvalCli(["eval", "--compare", basePath, "--candidate", candPath, "--json"], {
			cwd: dir,
			writeLine: (line) => promoteLines.push(line),
		});
		expect(promoteRes).toEqual({ handled: true, exitCode: 0 });
		const promoted = JSON.parse(promoteLines[0]) as EvalComparisonReport;
		expect(promoted.decision).toBe("promote");
		expect(promoted.promotionGate.n).toBe(20);

		const rejectLines: string[] = [];
		const rejectRes = runEvalCli(["eval", "--compare", basePath, "--candidate", rejectPath, "--json"], {
			cwd: dir,
			writeLine: (line) => rejectLines.push(line),
		});
		expect(rejectRes).toEqual({ handled: true, exitCode: 1 });
		expect((JSON.parse(rejectLines[0]) as EvalComparisonReport).decision).toBe("reject");

		const smokeBasePath = join(dir, "smoke-base.json");
		expect(
			runEvalCli(["eval", "--suite", SMOKE_MANIFEST, "--out", smokeBasePath, "--json"], {
				cwd: dir,
				writeLine: () => {},
			}),
		).toEqual({ handled: true, exitCode: 0 });

		const combinedLines: string[] = [];
		const combinedRes = runEvalCli(
			["eval", "--suite", SMOKE_MANIFEST, "--compare", smokeBasePath, "--min-held-out", "2", "--json"],
			{ cwd: dir, writeLine: (line) => combinedLines.push(line) },
		);
		expect(combinedRes).toEqual({ handled: true, exitCode: 0 });
		const combined = JSON.parse(combinedLines[0]) as { report: EvalRunReport; comparison: EvalComparisonReport };
		expect(combined.report.summary.overall.passed).toBe(4);
		expect(combined.comparison.heldOutCount).toBe(2);
		expect(combined.comparison.decision).toBe("inconclusive");
	});
});
