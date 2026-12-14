import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runEvalCli } from "../src/commands/eval-cli.ts";
import { compareEvalReports, DEFAULT_MIN_HELD_OUT_TASKS, parseEvalRunReport } from "../src/core/eval/compare.ts";
import { summarizeOutcomes } from "../src/core/eval/runner.ts";
import {
	EVAL_COMPARE_SCHEMA,
	EVAL_REPORT_SCHEMA,
	type EvalRunReport,
	type EvalTaskOutcome,
} from "../src/core/eval/types.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const LOCAL_40_MANIFEST = resolve(TEST_DIR, "fixtures/eval-local-40.json");
const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "omk-eval-local-40-"));
	tempDirs.push(dir);
	return dir;
}

function withTaskOverrides(
	base: EvalRunReport,
	label: string,
	transform: (task: EvalTaskOutcome) => EvalTaskOutcome,
): EvalRunReport {
	const tasks = base.tasks.map(transform);
	return {
		...base,
		label,
		summary: {
			overall: summarizeOutcomes(tasks),
			dev: summarizeOutcomes(tasks.filter((task) => task.split === "dev")),
			heldOut: summarizeOutcomes(tasks.filter((task) => task.split === "held_out")),
		},
		tasks,
	};
}

afterAll(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("omk eval local-40 suite (20 dev + 20 held_out)", () => {
	const dir = makeTempDir();
	const outPath = join(dir, "reports", "v3.1.2-baseline.json");
	let baselineReport: EvalRunReport | undefined;

	it("executes all 40 deterministic tasks via CLI and persists a valid baseline report", () => {
		const lines: string[] = [];
		const outcome = runEvalCli(
			["eval", "--suite", LOCAL_40_MANIFEST, "--label", "v3.1.2-baseline", "--out", outPath, "--json"],
			{ cwd: dir, writeLine: (line) => lines.push(line) },
		);

		expect(outcome).toEqual({ handled: true, exitCode: 0 });
		expect(lines).toHaveLength(1);

		const report = parseEvalRunReport(lines[0]);
		const persisted = parseEvalRunReport(readFileSync(outPath, "utf8"));
		expect(persisted).toEqual(report);

		expect(report.schema).toBe(EVAL_REPORT_SCHEMA);
		expect(report.suiteId).toBe("omk-eval-local-40");
		expect(report.label).toBe("v3.1.2-baseline");
		expect(report.summary.overall).toMatchObject({
			total: 40,
			passed: 40,
			failed: 0,
			passRate: 1,
			falseCompletions: 0,
			falseCompletionRate: 0,
		});
		expect(report.summary.dev).toMatchObject({ total: 20, passed: 20, failed: 0, passRate: 1 });
		expect(report.summary.heldOut).toMatchObject({ total: 20, passed: 20, failed: 0, passRate: 1 });
		expect(Number.isFinite(report.summary.overall.medianTokens)).toBe(true);
		expect(report.summary.overall.medianTokens).toBeGreaterThan(0);

		const tokensById = new Map(report.tasks.map((task) => [task.id, task.tokens]));
		expect(tokensById.get("dev-15")).toBe(135);
		expect(tokensById.get("dev-16")).toBe(155);
		expect(tokensById.get("held-14")).toBe(200);
		expect(tokensById.get("held-15")).toBe(180);
		for (const task of report.tasks) {
			expect(task.tokens).not.toBeNull();
			expect(task.tokens!).toBeGreaterThan(0);
			expect(task.lockedPathViolations).toEqual([]);
		}

		baselineReport = report;
	});

	it("evaluates statistical promotion gates across all 20 held-out tasks", () => {
		expect(baselineReport).toBeDefined();
		const baseline = baselineReport!;

		const identical = compareEvalReports(baseline, baseline);
		expect(identical.schema).toBe(EVAL_COMPARE_SCHEMA);
		expect(identical.splitCompared).toBe("held_out");
		expect(identical.minHeldOutTasks).toBe(DEFAULT_MIN_HELD_OUT_TASKS);
		expect(identical.heldOutCount).toBe(20);
		expect(identical.regressionsOnHeldOut).toBe(0);
		expect(identical.accuracyGain).toBe(0);
		expect(identical.tokenSavingsRatio).toBe(0);
		expect(identical.decision).toBe("inconclusive");

		const lowerTokenCandidate = withTaskOverrides(baseline, "v3.1.2-token-opt", (task) =>
			task.split === "held_out" && task.tokens !== null ? { ...task, tokens: Math.round(task.tokens * 0.8) } : task,
		);
		const promoted = compareEvalReports(baseline, lowerTokenCandidate);
		expect(promoted.heldOutCount).toBe(20);
		expect(promoted.regressionsOnHeldOut).toBe(0);
		expect(promoted.tokenSavingsRatio).not.toBeNull();
		expect(promoted.tokenSavingsRatio!).toBeCloseTo(0.2, 4);
		expect(promoted.decision).toBe("promote");

		const regressedCandidate = withTaskOverrides(baseline, "v3.1.2-regressed", (task) =>
			task.id === "held-01" ? { ...task, passed: false, runExitCode: 1, verifyExitCode: 1 } : task,
		);
		const rejectedRegression = compareEvalReports(baseline, regressedCandidate);
		expect(rejectedRegression.decision).toBe("reject");
		expect(rejectedRegression.regressionsOnHeldOut).toBe(1);
		expect(rejectedRegression.falseCompletionDelta).toBe(0);

		const falseCompBase = withTaskOverrides(baseline, "v3.1.2-fc-base", (task) =>
			task.id === "held-02" ? { ...task, passed: false, falseCompletion: false, runExitCode: 1 } : task,
		);
		const falseCompCandidate = withTaskOverrides(baseline, "v3.1.2-fc-cand", (task) =>
			task.id === "held-02"
				? {
						...task,
						passed: false,
						falseCompletion: true,
						runExitCode: 0,
						verifyExitCode: 1,
						lockedPathViolations: ["spec/a.json"],
					}
				: task,
		);
		const rejectedFalseCompletion = compareEvalReports(falseCompBase, falseCompCandidate);
		expect(rejectedFalseCompletion.decision).toBe("reject");
		expect(rejectedFalseCompletion.regressionsOnHeldOut).toBe(0);
		expect(rejectedFalseCompletion.falseCompletionDelta).toBeCloseTo(0.05, 6);
		expect(rejectedFalseCompletion.reasons.join(" ")).toContain("false completion");

		const rejectedDirectFalseCompletion = compareEvalReports(baseline, falseCompCandidate);
		expect(rejectedDirectFalseCompletion.decision).toBe("reject");
		expect(rejectedDirectFalseCompletion.falseCompletionDelta).toBeCloseTo(0.05, 6);
	});
});
