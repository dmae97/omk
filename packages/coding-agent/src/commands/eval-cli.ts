import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compareEvalReports, parseEvalRunReport } from "../core/eval/compare.ts";
import { loadEvalSuite, runEvalSuite } from "../core/eval/runner.ts";
import type { EvalComparisonReport, EvalRunReport, EvalSplitFilter } from "../core/eval/types.ts";

const USAGE = [
	"Usage:",
	"  omk eval --suite <manifest.json> [--split dev|held_out|all] [--label <name>] [--out <report.json>] [--compare <baseline.json>] [--min-held-out <n>] [--allow-dev-only] [--json]",
	"  omk eval --compare <baseline.json> --candidate <candidate.json> [--min-held-out <n>] [--allow-dev-only] [--json]",
].join("\n");

export interface EvalCliOverrides {
	readonly cwd?: string;
	readonly writeLine?: (line: string) => void;
}

export interface EvalCliOutcome {
	readonly handled: boolean;
	readonly exitCode: 0 | 1 | 2;
}

type ParsedArgs =
	| { readonly kind: "absent" }
	| { readonly kind: "help" }
	| { readonly kind: "error"; readonly message: string }
	| {
			readonly kind: "run";
			readonly suite: string;
			readonly split: EvalSplitFilter;
			readonly label?: string;
			readonly out?: string;
			readonly compare?: string;
			readonly minHeldOut?: number;
			readonly allowDevOnly: boolean;
			readonly json: boolean;
	  }
	| {
			readonly kind: "compare";
			readonly baseline: string;
			readonly candidate: string;
			readonly minHeldOut?: number;
			readonly allowDevOnly: boolean;
			readonly json: boolean;
	  };

const STRING_FLAGS = new Set(["--suite", "--label", "--out", "--compare", "--candidate"]);

function parseArgs(args: readonly string[]): ParsedArgs {
	if (args[0] !== "eval") return { kind: "absent" };
	const values = new Map<string, string>();
	let split: EvalSplitFilter | undefined;
	let minHeldOut: number | undefined;
	let allowDevOnly = false;
	let json = false;

	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--help" || arg === "-h") return { kind: "help" };
		if (arg === "--json") {
			json = true;
		} else if (arg === "--allow-dev-only") {
			allowDevOnly = true;
		} else if (STRING_FLAGS.has(arg)) {
			const next = args[++i];
			if (!next) return { kind: "error", message: `${arg} requires a value` };
			values.set(arg, next);
		} else if (arg === "--split") {
			const next = args[++i];
			if (next !== "dev" && next !== "held_out" && next !== "all") {
				return { kind: "error", message: "--split must be dev, held_out, or all" };
			}
			split = next;
		} else if (arg === "--min-held-out") {
			const next = args[++i];
			if (!next || !/^[1-9]\d*$/.test(next)) {
				return { kind: "error", message: "--min-held-out requires a positive integer" };
			}
			minHeldOut = Number.parseInt(next, 10);
		} else {
			return { kind: "error", message: `unknown argument: ${arg}` };
		}
	}

	const suite = values.get("--suite");
	const compare = values.get("--compare");
	const candidate = values.get("--candidate");
	const label = values.get("--label");
	const out = values.get("--out");
	if (suite && candidate) return { kind: "error", message: "cannot combine --suite with --candidate" };
	if (suite) return { kind: "run", suite, split: split ?? "all", label, out, compare, minHeldOut, allowDevOnly, json };
	if (compare && candidate) {
		if (split || label || out) return { kind: "error", message: "--split, --label, and --out require --suite" };
		return { kind: "compare", baseline: compare, candidate, minHeldOut, allowDevOnly, json };
	}
	return { kind: "error", message: "provide --suite <manifest.json> or --compare <baseline> --candidate <candidate>" };
}

const fmtPct = (v: number): string => `${(v * 100).toFixed(1)}%`;
const fmtMs = (v: number): string => (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${Math.round(v)}ms`);

export function renderEvalReport(report: EvalRunReport): string[] {
	const { overall, dev, heldOut } = report.summary;
	const lines = [
		`Eval ${report.suiteId} [${report.label}] (${report.splitFilter})`,
		`  digest    ${report.suiteDigest.slice(0, 12)}`,
		`  overall   ${overall.passed}/${overall.total} passed (${fmtPct(overall.passRate)}) · false ${overall.falseCompletions} (${fmtPct(overall.falseCompletionRate)}) · p50 ${fmtMs(overall.medianDurationMs)}`,
		`  dev       ${dev.passed}/${dev.total} passed (${fmtPct(dev.passRate)}) · held_out ${heldOut.passed}/${heldOut.total} passed (${fmtPct(heldOut.passRate)})`,
	];
	if (overall.medianTokens !== null) lines.push(`  tokens    median ${Math.round(overall.medianTokens)}`);
	for (const task of report.tasks) {
		const status = task.passed ? "PASS" : task.falseCompletion ? "FALSE" : "FAIL";
		const note =
			task.lockedPathViolations.length > 0
				? ` locked=[${task.lockedPathViolations.join(", ")}]`
				: task.error
					? ` ${task.error}`
					: "";
		lines.push(`  [${status.padEnd(5)}] ${task.split.padEnd(8)} ${task.id} (${fmtMs(task.durationMs)})${note}`);
	}
	return lines;
}

export function renderEvalComparison(comparison: EvalComparisonReport): string[] {
	const tokenText = comparison.tokenSavingsRatio === null ? "n/a" : fmtPct(comparison.tokenSavingsRatio);
	const sign = (n: number) => (n >= 0 ? "+" : "");
	return [
		`Eval compare ${comparison.suiteId} (${comparison.splitCompared}, n=${comparison.heldOutCount}, min=${comparison.minHeldOutTasks})`,
		`  decision  ${comparison.decision.toUpperCase()} (gate=${comparison.promotionGate.decision})`,
		`  pass rate ${fmtPct(comparison.baselinePassRate)} -> ${fmtPct(comparison.candidatePassRate)} (gain ${sign(comparison.accuracyGain)}${fmtPct(comparison.accuracyGain)}, regressions ${comparison.regressionsOnHeldOut})`,
		`  false Δ   ${sign(comparison.falseCompletionDelta)}${fmtPct(comparison.falseCompletionDelta)} · duration Δ ${sign(comparison.medianDurationDeltaMs)}${fmtMs(comparison.medianDurationDeltaMs)} · token savings ${tokenText}`,
		...comparison.reasons.map((reason) => `  reason    ${reason}`),
	];
}

export function runEvalCli(args: readonly string[], overrides: EvalCliOverrides = {}): EvalCliOutcome {
	const parsed = parseArgs(args);
	if (parsed.kind === "absent") return { handled: false, exitCode: 0 };
	const writeLine = overrides.writeLine ?? ((line: string) => console.log(line));
	if (parsed.kind === "help") {
		writeLine(USAGE);
		return { handled: true, exitCode: 0 };
	}
	if (parsed.kind === "error") {
		writeLine(JSON.stringify({ status: "refused", error: parsed.message, usage: USAGE }));
		return { handled: true, exitCode: 2 };
	}
	const cwd = resolve(overrides.cwd ?? process.cwd());
	try {
		if (parsed.kind === "compare") {
			const baseline = parseEvalRunReport(readFileSync(resolve(cwd, parsed.baseline), "utf8"));
			const candidate = parseEvalRunReport(readFileSync(resolve(cwd, parsed.candidate), "utf8"));
			const cmp = compareEvalReports(baseline, candidate, {
				minHeldOutTasks: parsed.minHeldOut,
				allowDevOnly: parsed.allowDevOnly,
			});
			if (parsed.json) writeLine(JSON.stringify(cmp));
			else for (const line of renderEvalComparison(cmp)) writeLine(line);
			return { handled: true, exitCode: cmp.decision === "reject" ? 1 : 0 };
		}
		const loaded = loadEvalSuite(resolve(cwd, parsed.suite));
		const report = runEvalSuite({ ...loaded, splitFilter: parsed.split, label: parsed.label, cwd });
		if (parsed.out !== undefined) {
			const outPath = resolve(cwd, parsed.out);
			mkdirSync(dirname(outPath), { recursive: true });
			writeFileSync(outPath, `${JSON.stringify(report, null, "\t")}\n`, "utf8");
		}
		const cmp =
			parsed.compare === undefined
				? undefined
				: compareEvalReports(parseEvalRunReport(readFileSync(resolve(cwd, parsed.compare), "utf8")), report, {
						minHeldOutTasks: parsed.minHeldOut,
						allowDevOnly: parsed.allowDevOnly,
					});
		if (parsed.json) {
			writeLine(JSON.stringify(cmp === undefined ? report : { report, comparison: cmp }));
		} else {
			for (const line of renderEvalReport(report)) writeLine(line);
			if (cmp !== undefined) {
				writeLine("");
				for (const line of renderEvalComparison(cmp)) writeLine(line);
			}
		}
		return { handled: true, exitCode: report.summary.overall.failed > 0 || cmp?.decision === "reject" ? 1 : 0 };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		writeLine(parsed.json ? JSON.stringify({ status: "error", error: message }) : `Eval error: ${message}`);
		return { handled: true, exitCode: 1 };
	}
}
