#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const PROVENANCE_KEYS = ["modelId", "reasoningEffort", "taskSetDigest", "timeoutMs", "budgetCapUsd"];

function assertFiniteNonNegative(value, label) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new RangeError(`${label} must be a finite non-negative number`);
	}
}

function median(values) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[index];
}

const REQUIRED_PROVENANCE_STRINGS = ["modelId", "reasoningEffort", "taskSetDigest"];
const REQUIRED_PROVENANCE_NUMBERS = ["timeoutMs", "budgetCapUsd"];

function validateProvenance(base, candidate, harness) {
	if (!base || typeof base !== "object") {
		throw new RangeError("baseline provenance object is required");
	}
	if (!candidate || typeof candidate !== "object") {
		throw new RangeError(`provenance object is required for harness "${harness}"`);
	}
	for (const key of REQUIRED_PROVENANCE_STRINGS) {
		if (typeof candidate[key] !== "string" || !candidate[key].trim()) {
			throw new RangeError(`missing required provenance string "${key}" for harness "${harness}"`);
		}
	}
	for (const key of REQUIRED_PROVENANCE_NUMBERS) {
		if (typeof candidate[key] !== "number" || !Number.isFinite(candidate[key]) || candidate[key] <= 0) {
			throw new RangeError(`missing required positive provenance number "${key}" for harness "${harness}"`);
		}
	}
	for (const key of PROVENANCE_KEYS) {
		if (candidate[key] !== base[key]) {
			throw new Error(`provenance mismatch for harness "${harness}" on field "${key}"`);
		}
	}
}
function summarizeHarnessRun(run) {
	if (!run || typeof run.harness !== "string" || !run.harness.trim()) {
		throw new RangeError("run.harness must be a non-empty string");
	}
	if (typeof run.harnessVersion !== "string" || !run.harnessVersion.trim()) {
		throw new RangeError(`run.harnessVersion must be a non-empty string for harness "${run.harness}"`);
	}
	if (!Array.isArray(run.trials) || run.trials.length === 0) {
		throw new RangeError(`run "${run.harness}" must contain at least one trial`);
	}

	const byTask = new Map();
	const seenKeys = new Set();
	const solvedTokens = [];
	const wallTimes = [];
	let totalCostUsd = 0;
	let failedCostUsd = 0;
	let passedCostUsd = 0;
	let failedTrialCount = 0;

	let hasUnknownCost = false;
	for (const trial of run.trials) {
		if (typeof trial.taskId !== "string" || !trial.taskId.trim()) throw new RangeError("invalid taskId");
		if (!Number.isInteger(trial.attempt) || trial.attempt < 1) throw new RangeError("invalid attempt");
		if (typeof trial.passed !== "boolean") throw new RangeError("invalid passed flag");
		assertFiniteNonNegative(trial.tokens, "trial.tokens");
		assertFiniteNonNegative(trial.wallTimeMs, "trial.wallTimeMs");
		if (trial.costUsd !== null) assertFiniteNonNegative(trial.costUsd, "trial.costUsd");

		const key = `${trial.taskId}\0${trial.attempt}`;
		if (seenKeys.has(key)) throw new Error(`duplicate trial ${trial.taskId}#${trial.attempt} in ${run.harness}`);
		seenKeys.add(key);

		const list = byTask.get(trial.taskId) ?? [];
		list.push(trial);
		byTask.set(trial.taskId, list);

		wallTimes.push(trial.wallTimeMs);
		if (trial.costUsd === null) {
			hasUnknownCost = true;
		} else {
			totalCostUsd += trial.costUsd;
		}
		if (trial.passed) {
			solvedTokens.push(trial.tokens);
			if (trial.costUsd !== null) passedCostUsd += trial.costUsd;
		} else {
			failedTrialCount += 1;
			if (trial.costUsd !== null) failedCostUsd += trial.costUsd;
		}
	}

	const taskIds = [...byTask.keys()].sort();
	let passAt1Count = 0;
	let passAtKCount = 0;
	let allKSuccessCount = 0;
	let solvedTrialCount = 0;

	const attempt1ByTask = new Map();
	const attemptCountsByTask = [];
	for (const taskId of taskIds) {
		const trials = byTask.get(taskId).sort((a, b) => a.attempt - b.attempt);
		for (let idx = 0; idx < trials.length; idx += 1) {
			const expectedAttempt = idx + 1;
			if (trials[idx].attempt !== expectedAttempt) {
				throw new RangeError(
					`task "${taskId}" in harness "${run.harness}" requires contiguous attempts starting at attempt 1 (expected ${expectedAttempt}, got ${trials[idx].attempt})`,
				);
			}
		}
		const firstAttempt = trials.find((t) => t.attempt === 1);
		if (firstAttempt?.passed === true) passAt1Count += 1;
		if (trials.some((t) => t.passed)) passAtKCount += 1;
		if (trials.every((t) => t.passed)) allKSuccessCount += 1;
		solvedTrialCount += trials.filter((t) => t.passed).length;
		attempt1ByTask.set(taskId, firstAttempt?.passed === true);
		attemptCountsByTask.push([taskId, trials.length]);
	}

	const taskCount = taskIds.length;
	return {
		taskIds,
		attemptCountsSignature: JSON.stringify(attemptCountsByTask),
		attempt1ByTask,
		summary: {
			...(typeof run.harnessVersion === "string" && run.harnessVersion.trim()
				? { harnessVersion: run.harnessVersion.trim() }
				: {}),
			taskCount,
			trialCount: run.trials.length,
			failedTrialCount,
			passAt1: passAt1Count / taskCount,
			passAtK: passAtKCount / taskCount,
			allKSuccess: allKSuccessCount / taskCount,
			medianTokensPerSolvedTask: median(solvedTokens),
			p95WallTimeMs: percentile(wallTimes, 95),
			totalCostUsd: hasUnknownCost ? null : Number(totalCostUsd.toFixed(6)),
			passedCostUsd: hasUnknownCost ? null : Number(passedCostUsd.toFixed(6)),
			failedCostUsd: hasUnknownCost ? null : Number(failedCostUsd.toFixed(6)),
			costPerSolvedTaskUsd:
				!hasUnknownCost && solvedTrialCount > 0 ? Number((totalCostUsd / solvedTrialCount).toFixed(6)) : null,
		},
	};
}

function percentDelta(current, baseline) {
	if (current === null || baseline === null || baseline === 0) return null;
	return Number((((current - baseline) / baseline) * 100).toFixed(2));
}

function exactMcNemarTwoSidedP(b, c) {
	const n = b + c;
	if (n === 0) return 1;
	const k = Math.min(b, c);
	let tail = 0;
	let coeff = 1;
	for (let i = 0; i <= k; i += 1) {
		if (i > 0) coeff = (coeff * (n - i + 1)) / i;
		tail += coeff * 0.5 ** n;
	}
	return Number(Math.min(1, 2 * tail).toFixed(6));
}

export function compareSameModelHarnesses(input) {
	if (!input || !Array.isArray(input.runs) || input.runs.length < 2) {
		throw new RangeError("compareSameModelHarnesses requires at least 2 harness runs");
	}
	const baselineRun = input.runs.find((r) => r.harness === input.baselineHarness);
	if (!baselineRun) {
		throw new RangeError(`baselineHarness "${input.baselineHarness}" not found in runs`);
	}

	const baseProvenance = baselineRun.provenance;
	const harnesses = {};
	const attempt1ByHarness = {};
	let referenceTaskSignature = null;
	let referenceAttemptCountsSignature = null;

	for (const run of input.runs) {
		validateProvenance(baseProvenance, run.provenance, run.harness);
		if (
			!input.grader ||
			input.grader.independent !== true ||
			typeof input.grader.graderId !== "string" ||
			!input.grader.graderId.trim()
		) {
			throw new Error("independent grader metadata required (independent: true, non-empty graderId)");
		}
		if (harnesses[run.harness]) throw new Error(`duplicate harness "${run.harness}"`);
		const { taskIds, attemptCountsSignature, attempt1ByTask, summary } = summarizeHarnessRun(run);
		const signature = JSON.stringify(taskIds);
		if (referenceTaskSignature === null) {
			referenceTaskSignature = signature;
			referenceAttemptCountsSignature = attemptCountsSignature;
		} else if (signature !== referenceTaskSignature) {
			throw new Error(`task set mismatch for harness "${run.harness}"`);
		} else if (attemptCountsSignature !== referenceAttemptCountsSignature) {
			throw new Error(`attempt count mismatch for harness "${run.harness}"`);
		}
		harnesses[run.harness] = summary;
		attempt1ByHarness[run.harness] = attempt1ByTask;
	}

	const baseSummary = harnesses[input.baselineHarness];
	const deltas = {};
	for (const [name, summary] of Object.entries(harnesses)) {
		if (name === input.baselineHarness) continue;
		const baseAttempt1 = attempt1ByHarness[input.baselineHarness];
		const candAttempt1 = attempt1ByHarness[name];
		let candidateOnly = 0;
		let baselineOnly = 0;
		for (const [taskId, basePass] of baseAttempt1.entries()) {
			const candPass = candAttempt1.get(taskId) === true;
			if (candPass && !basePass) candidateOnly += 1;
			else if (!candPass && basePass) baselineOnly += 1;
		}
		deltas[name] = {
			deltaPassAt1Pp: Number(((summary.passAt1 - baseSummary.passAt1) * 100).toFixed(2)),
			deltaPassAtKPp: Number(((summary.passAtK - baseSummary.passAtK) * 100).toFixed(2)),
			deltaAllKSuccessPp: Number(((summary.allKSuccess - baseSummary.allKSuccess) * 100).toFixed(2)),
			deltaMedianTokensPct: percentDelta(summary.medianTokensPerSolvedTask, baseSummary.medianTokensPerSolvedTask),
			deltaCostPerSolvedPct: percentDelta(summary.costPerSolvedTaskUsd, baseSummary.costPerSolvedTaskUsd),
			pairedPassAt1: {
				candidateOnly,
				baselineOnly,
				exactMcNemarPValue: exactMcNemarTwoSidedP(candidateOnly, baselineOnly),
			},
		};
	}

	return {
		schemaVersion: "omk.same-model-harness-compare.v1",
		ok: true,
		baselineHarness: input.baselineHarness,
		provenance: baseProvenance,
		harnesses,
		deltas,
		claimBoundary: "self-measured paired manifest comparison; not an independent leaderboard ranking",
	};
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
	const manifestPath = process.argv[2];
	if (!manifestPath) {
		console.error("Usage: node scripts/bench/same-model-harness-compare.mjs <manifest.json>");
		process.exit(2);
	}
	const payload = JSON.parse(readFileSync(manifestPath, "utf8"));
	console.log(JSON.stringify(compareSameModelHarnesses(payload), null, 2));
}
