import { type ArmObservation, evaluatePromotion, type PairedBlock } from "../performance-upgrade/promotion-gate.ts";
import { median, summarizeOutcomes } from "./runner.ts";
import {
	assertEval,
	EVAL_COMPARE_SCHEMA,
	EVAL_REPORT_SCHEMA,
	type EvalComparisonReport,
	type EvalRunReport,
	type EvalSplit,
	type EvalTaskOutcome,
	EvalValidationError,
	isRecord,
} from "./types.ts";

export const DEFAULT_MIN_HELD_OUT_TASKS = 20;
export const DEFAULT_CAP_MS = 30_000;
const ACCURACY_GAIN_THRESHOLD = 0.02;
const TOKEN_SAVINGS_THRESHOLD = 0.15;
const FLOAT_EPS = 1e-12;

export interface EvalCompareOptions {
	readonly minHeldOutTasks?: number;
	readonly allowDevOnly?: boolean;
	readonly capMs?: number;
}

const isNonNeg = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isExitCode = (v: unknown): v is number | null => v === null || typeof v === "number";

function parseTaskOutcome(raw: unknown, idx: number): EvalTaskOutcome {
	const f = `tasks[${idx}]`;
	assertEval(isRecord(raw), `${f} must be object`);
	assertEval(typeof raw.id === "string" && raw.id.length > 0, `${f}.id invalid`);
	assertEval(raw.split === "dev" || raw.split === "held_out", `${f}.split invalid`);
	assertEval(
		typeof raw.passed === "boolean" && typeof raw.falseCompletion === "boolean" && typeof raw.timedOut === "boolean",
		`${f} flags invalid`,
	);
	assertEval(
		Array.isArray(raw.lockedPathViolations) && raw.lockedPathViolations.every((v) => typeof v === "string"),
		`${f}.lockedPathViolations invalid`,
	);
	assertEval(isNonNeg(raw.durationMs), `${f}.durationMs invalid`);
	assertEval(raw.tokens === null || isNonNeg(raw.tokens), `${f}.tokens invalid`);
	assertEval(isExitCode(raw.runExitCode) && isExitCode(raw.verifyExitCode), `${f} exit codes invalid`);
	return {
		id: raw.id as string,
		split: raw.split as EvalSplit,
		passed: raw.passed as boolean,
		falseCompletion: raw.falseCompletion as boolean,
		lockedPathViolations: raw.lockedPathViolations as string[],
		runExitCode: raw.runExitCode as number | null,
		verifyExitCode: raw.verifyExitCode as number | null,
		timedOut: raw.timedOut as boolean,
		durationMs: raw.durationMs as number,
		tokens: raw.tokens as number | null,
		...(typeof raw.error === "string" && { error: raw.error }),
	};
}

export function parseEvalRunReport(rawJson: string): EvalRunReport {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch (error) {
		throw new EvalValidationError(`invalid report JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	assertEval(isRecord(parsed), "report must be JSON object");
	assertEval(parsed.schema === EVAL_REPORT_SCHEMA, `report schema must be "${EVAL_REPORT_SCHEMA}"`);
	assertEval(typeof parsed.suiteId === "string" && parsed.suiteId.length > 0, "report.suiteId invalid");
	assertEval(typeof parsed.suiteDigest === "string" && parsed.suiteDigest.length > 0, "report.suiteDigest invalid");
	assertEval(Array.isArray(parsed.tasks), "report.tasks must be array");
	const sf = parsed.splitFilter;
	assertEval(sf === "dev" || sf === "held_out" || sf === "all", "report.splitFilter invalid");
	const tasks = parsed.tasks.map((task, idx) => parseTaskOutcome(task, idx));
	return {
		schema: EVAL_REPORT_SCHEMA,
		suiteId: parsed.suiteId as string,
		suiteDigest: parsed.suiteDigest as string,
		label: typeof parsed.label === "string" ? parsed.label : "run",
		splitFilter: sf,
		gitHead: typeof parsed.gitHead === "string" ? parsed.gitHead : null,
		createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
		summary: {
			overall: summarizeOutcomes(tasks),
			dev: summarizeOutcomes(tasks.filter((t) => t.split === "dev")),
			heldOut: summarizeOutcomes(tasks.filter((t) => t.split === "held_out")),
		},
		tasks,
	};
}

function indexSplit(tasks: readonly EvalTaskOutcome[], split: EvalSplit): Map<string, EvalTaskOutcome> {
	const map = new Map<string, EvalTaskOutcome>();
	for (const task of tasks) {
		if (task.split !== split) continue;
		assertEval(!map.has(task.id), `duplicate task id in report: ${task.id}`);
		map.set(task.id, task);
	}
	return map;
}

const toArm = (task: EvalTaskOutcome): ArmObservation => ({
	latencyMs: task.timedOut && !task.passed ? null : task.durationMs,
	success: task.passed,
	falseCompletion: task.falseCompletion,
});

export function compareEvalReports(
	baseline: EvalRunReport,
	candidate: EvalRunReport,
	options: EvalCompareOptions = {},
): EvalComparisonReport {
	assertEval(
		baseline.suiteDigest === candidate.suiteDigest,
		`suiteDigest mismatch: ${baseline.suiteDigest} vs ${candidate.suiteDigest}`,
	);
	assertEval(baseline.suiteId === candidate.suiteId, `suiteId mismatch: ${baseline.suiteId} vs ${candidate.suiteId}`);
	const minHeldOutTasks = options.minHeldOutTasks ?? DEFAULT_MIN_HELD_OUT_TASKS;
	assertEval(Number.isSafeInteger(minHeldOutTasks) && minHeldOutTasks >= 1, "minHeldOutTasks must be positive int");
	const capMs = options.capMs ?? DEFAULT_CAP_MS;
	assertEval(capMs > 0 && Number.isFinite(capMs), "capMs must be positive finite number");

	const baseHeld = indexSplit(baseline.tasks, "held_out");
	const candHeld = indexSplit(candidate.tasks, "held_out");
	const useHeldOut = baseHeld.size > 0 || candHeld.size > 0;
	assertEval(useHeldOut || Boolean(options.allowDevOnly), "no held_out tasks; pass --allow-dev-only for dev split");
	const splitCompared: EvalSplit = useHeldOut ? "held_out" : "dev";
	const baseMap = useHeldOut ? baseHeld : indexSplit(baseline.tasks, "dev");
	const candMap = useHeldOut ? candHeld : indexSplit(candidate.tasks, "dev");
	const ids = [...baseMap.keys()].sort();
	assertEval(
		ids.length > 0 && baseMap.size === candMap.size && ids.every((id) => candMap.has(id)),
		`${splitCompared} task IDs do not match between baseline and candidate`,
	);

	const pairs = ids.map((id) => [baseMap.get(id)!, candMap.get(id)!] as const);
	const heldOutCount = useHeldOut ? pairs.length : 0;
	const basePassed = pairs.filter(([b]) => b.passed).length;
	const candPassed = pairs.filter(([, c]) => c.passed).length;
	const baseFalse = pairs.filter(([b]) => b.falseCompletion).length;
	const candFalse = pairs.filter(([, c]) => c.falseCompletion).length;
	const regressionsOnHeldOut = pairs.filter(([b, c]) => b.passed && !c.passed).length;
	const tokenPairs = pairs.filter(([b, c]) => b.tokens !== null && c.tokens !== null);
	const baseTokSum = tokenPairs.reduce((sum, [b]) => sum + (b.tokens ?? 0), 0);
	const candTokSum = tokenPairs.reduce((sum, [, c]) => sum + (c.tokens ?? 0), 0);

	const blocks: PairedBlock[] = pairs.map(([b, c], idx) => ({
		blockId: b.id,
		order: idx % 2 === 0 ? "01" : "10",
		baseline: toArm(b),
		candidate: toArm(c),
	}));

	const baselinePassRate = basePassed / pairs.length;
	const candidatePassRate = candPassed / pairs.length;
	const accuracyGain = candidatePassRate - baselinePassRate;
	const falseCompletionDelta = (candFalse - baseFalse) / pairs.length;
	const medianDurationDeltaMs = median(pairs.map(([, c]) => c.durationMs)) - median(pairs.map(([b]) => b.durationMs));
	const tokenSavingsRatio =
		tokenPairs.length === pairs.length && baseTokSum > 0 ? (baseTokSum - candTokSum) / baseTokSum : null;

	const semanticGate = regressionsOnHeldOut === 0 && candFalse <= baseFalse && heldOutCount >= minHeldOutTasks;
	const promotionGate = evaluatePromotion(
		blocks,
		{ capMs, minLatencyGainMs: 0, successMargin: 0, falseCompletionMargin: 0 },
		semanticGate,
	);

	const reasons: string[] = [];
	let decision: "promote" | "reject" | "inconclusive";
	if (regressionsOnHeldOut > 0 || candFalse > baseFalse || promotionGate.decision === "harm") {
		decision = "reject";
		if (regressionsOnHeldOut > 0) reasons.push(`${regressionsOnHeldOut} regression(s) on ${splitCompared}`);
		if (candFalse > baseFalse)
			reasons.push(`false completion rate increased by ${(falseCompletionDelta * 100).toFixed(1)}%`);
		if (promotionGate.decision === "harm") reasons.push("promotionGate detected statistical harm");
	} else if (!useHeldOut) {
		decision = "inconclusive";
		reasons.push("dev-only comparison cannot promote; run held_out split for promotion");
	} else if (heldOutCount < minHeldOutTasks) {
		decision = "inconclusive";
		reasons.push(`held_out task count (${heldOutCount}) below minHeldOutTasks (${minHeldOutTasks})`);
	} else {
		const meetsAcc = accuracyGain + FLOAT_EPS >= ACCURACY_GAIN_THRESHOLD;
		const meetsTok =
			candPassed >= basePassed &&
			tokenSavingsRatio !== null &&
			tokenSavingsRatio + FLOAT_EPS >= TOKEN_SAVINGS_THRESHOLD;
		const meetsGate = promotionGate.decision === "promote";
		if (meetsAcc || meetsTok || meetsGate) {
			decision = "promote";
			if (meetsAcc) reasons.push(`accuracy gain +${(accuracyGain * 100).toFixed(1)}% (>= +2.0%) with 0 regressions`);
			if (meetsTok && tokenSavingsRatio !== null) {
				reasons.push(
					`token savings ${(tokenSavingsRatio * 100).toFixed(1)}% (>= 15.0%) with non-negative accuracy`,
				);
			}
			if (meetsGate) reasons.push("promotionGate approved statistical promotion");
		} else {
			decision = "inconclusive";
			reasons.push(
				"no regressions, but neither accuracy (>= +2.0%), token savings (>= 15.0%), nor gate threshold was met",
			);
		}
	}

	return {
		schema: EVAL_COMPARE_SCHEMA,
		suiteId: baseline.suiteId,
		suiteDigest: baseline.suiteDigest,
		splitCompared,
		minHeldOutTasks,
		heldOutCount,
		baselinePassRate,
		candidatePassRate,
		accuracyGain,
		regressionsOnHeldOut,
		falseCompletionDelta,
		medianDurationDeltaMs,
		tokenSavingsRatio,
		promotionGate,
		decision,
		reasons,
	};
}
