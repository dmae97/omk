/**
 * Regularized harness evolution (RRSI) primitives for agent harnesses (arXiv:2609.24972v3):
 * Eq. (4) L0 cosine-annealed edit budget, Eq. (5) stability floor, Eq. (6)-(7) L2 complexity-aware
 * cost gate, Eq. (15)-(17) within-band structural novelty, pre-eval leakage critic, and L1 pruning.
 */
import {
	type RrsiAnnealConfig,
	type RrsiSelectionInput,
	type RrsiSelectionVerdict,
	type RsiEvolutionHistoryEntry,
	type RsiLeakageScreenConfig,
	type RsiLeakageScreenResult,
	type RsiPruningCandidate,
	type RsiRegularizationConfig,
	type RsiRegularizationReport,
	STRUCTURAL_HARNESS_COMPONENTS,
} from "./rrsi-regularization-types.ts";

export * from "./rrsi-regularization-types.ts";

const STRUCTURAL_SET = new Set<string>(STRUCTURAL_HARNESS_COMPONENTS);

export function computeAnnealedEditBudget(round: number, totalRounds: number, config: RrsiAnnealConfig = {}): number {
	const minEdits = config.minEdits ?? 1;
	const maxEdits = config.maxEdits ?? 4;
	if (!Number.isInteger(totalRounds) || totalRounds <= 0) {
		throw new RangeError(`totalRounds must be a positive integer, got ${totalRounds}`);
	}
	if (!Number.isFinite(round) || round < 0) {
		throw new RangeError(`round must be finite >= 0, got ${round}`);
	}
	if (!Number.isInteger(minEdits) || !Number.isInteger(maxEdits) || minEdits < 1 || maxEdits < minEdits) {
		throw new RangeError(`edit bounds invalid: minEdits=${minEdits}, maxEdits=${maxEdits}`);
	}
	const clamped = Math.min(round, totalRounds);
	const raw = minEdits + (maxEdits - minEdits) * 0.5 * (1 + Math.cos((Math.PI * clamped) / totalRounds));
	return Math.max(minEdits, Math.min(maxEdits, Math.ceil(raw - 1e-12)));
}

export function findFalsifiedHypothesis(
	hypothesisKey: string,
	history: readonly RsiEvolutionHistoryEntry[],
): RsiEvolutionHistoryEntry | null {
	const key = hypothesisKey.trim();
	if (!key) return null;
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i].hypothesisKey === key) return history[i].accepted ? null : history[i];
	}
	return null;
}

export function detectEvolutionStall(
	history: readonly RsiEvolutionHistoryEntry[],
	windowRounds: number,
	noiseDelta: number,
): boolean {
	if (!Number.isInteger(windowRounds) || windowRounds <= 0 || history.length < windowRounds) return false;
	return history.slice(-windowRounds).every((entry) => !entry.accepted || entry.deltaScore <= noiseDelta);
}

export function computeStructuralNovelty(
	candidateComponents: readonly string[],
	history: readonly RsiEvolutionHistoryEntry[],
): number {
	const seen = new Set<string>();
	for (const entry of history) {
		if (!entry.accepted) continue;
		for (const comp of entry.components) {
			if (STRUCTURAL_SET.has(comp)) seen.add(comp);
		}
	}
	const unseen = new Set<string>();
	for (const comp of candidateComponents) {
		if (STRUCTURAL_SET.has(comp) && !seen.has(comp)) unseen.add(comp);
	}
	return unseen.size;
}

function stripInertSyntax(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/\/\/[^\n]*/g, "")
		.replace(/\s+/g, "");
}

export function screenRsiCandidateLeakage(
	candidateText: string,
	config: RsiLeakageScreenConfig = {},
): RsiLeakageScreenResult {
	const matched: string[] = [];
	for (const raw of config.forbiddenBenchmarkTokens ?? []) {
		const token = raw.trim();
		if (!token) continue;
		const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		if (new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "i").test(candidateText)) matched.push(token);
	}
	if (matched.length > 0) {
		return {
			passed: false,
			kind: "benchmark_leakage",
			matchedTokens: matched,
			reason: `candidate contains benchmark-specific leakage token(s): ${matched.join(", ")}`,
		};
	}
	if (
		typeof config.baselineText === "string" &&
		stripInertSyntax(candidateText) === stripInertSyntax(config.baselineText)
	) {
		return {
			passed: false,
			kind: "inert_change",
			matchedTokens: [],
			reason: "candidate introduces only whitespace or comment changes (inert edit)",
		};
	}
	return { passed: true, kind: "clean", matchedTokens: [], reason: "candidate passed pre-eval leakage screen" };
}

export function evaluateRrsiSelection(input: RrsiSelectionInput): RrsiSelectionVerdict {
	const {
		incumbentScore,
		candidateScore,
		bestObservedScore,
		incumbentPolicyTokens,
		candidatePolicyTokens,
		structuralNovelty,
		config,
	} = input;
	const valid =
		Number.isFinite(incumbentScore) &&
		Number.isFinite(candidateScore) &&
		Number.isFinite(bestObservedScore) &&
		Number.isFinite(incumbentPolicyTokens) &&
		incumbentPolicyTokens > 0 &&
		Number.isFinite(candidatePolicyTokens) &&
		candidatePolicyTokens >= 0 &&
		Number.isFinite(config.noiseDelta) &&
		config.noiseDelta >= 0;
	if (!valid) {
		return {
			admissible: false,
			branch: "rejected_invalid_metrics",
			deltaScore: Number.NaN,
			deltaCostRatio: Number.NaN,
			allowedCostRatio: null,
			withinBandObjective: null,
			reason: "RRSI selection requires finite score and positive incumbent policy-token metrics",
		};
	}
	const deltaScore = candidateScore - incumbentScore;
	const deltaCostRatio = (candidatePolicyTokens - incumbentPolicyTokens) / incumbentPolicyTokens;
	if (candidateScore < bestObservedScore - config.noiseDelta) {
		return {
			admissible: false,
			branch: "rejected_stability_floor",
			deltaScore,
			deltaCostRatio,
			allowedCostRatio: null,
			withinBandObjective: null,
			reason: `candidate score ${candidateScore.toFixed(4)} fell below stability floor ${(bestObservedScore - config.noiseDelta).toFixed(4)}`,
		};
	}
	if (deltaScore > config.noiseDelta) {
		const allowed = config.beta0 + config.beta1 * deltaScore;
		const admissible = deltaCostRatio <= allowed;
		return {
			admissible,
			branch: admissible ? "above_noise_admitted" : "rejected_cost_budget",
			deltaScore,
			deltaCostRatio,
			allowedCostRatio: allowed,
			withinBandObjective: null,
			reason: admissible
				? `above-noise gain (${deltaScore.toFixed(4)}) within cost budget (${deltaCostRatio.toFixed(3)} <= ${allowed.toFixed(3)})`
				: `token cost growth ${deltaCostRatio.toFixed(3)} exceeded L2 budget ${allowed.toFixed(3)} for deltaScore=${deltaScore.toFixed(4)}`,
		};
	}
	const w = config.withinBandWeights ?? { score: 0, cost: 1, novelty: 0.05 };
	const obj = w.score * deltaScore - w.cost * deltaCostRatio + w.novelty * structuralNovelty;
	const admissible = obj > 0;
	return {
		admissible,
		branch: admissible ? "within_band_admitted" : "rejected_within_noise_band",
		deltaScore,
		deltaCostRatio,
		allowedCostRatio: null,
		withinBandObjective: obj,
		reason: admissible
			? `within-band candidate admitted via cost/novelty objective (${obj.toFixed(4)} > 0)`
			: `within-band candidate rejected (${obj.toFixed(4)} <= 0; score gain within noise band ${config.noiseDelta})`,
	};
}

export function identifyPrunableComponents(
	history: readonly RsiEvolutionHistoryEntry[],
	activeComponents: readonly string[],
	pruneWindowRounds: number,
): readonly RsiPruningCandidate[] {
	if (!Number.isInteger(pruneWindowRounds) || pruneWindowRounds <= 0 || history.length < pruneWindowRounds) return [];
	const recent = history.slice(-pruneWindowRounds);
	const targets: RsiPruningCandidate[] = [];
	for (const component of new Set(activeComponents)) {
		const matching = recent.filter((entry) => entry.components.includes(component));
		if (matching.length === 0) continue;
		const bestDeltaScore = Math.max(...matching.map((entry) => entry.deltaScore));
		if (bestDeltaScore <= 0) targets.push({ component, roundsObserved: matching.length, bestDeltaScore });
	}
	return targets;
}

export function evaluateRrsiPreEval(params: {
	reg: RsiRegularizationConfig;
	baselineContent: string;
	nextContent: string;
	editCount?: number;
	hypothesisKey?: string;
	components?: readonly string[];
}): { report: RsiRegularizationReport; rejectReason: string | null } {
	const { reg, baselineContent, nextContent } = params;
	const editBudget = computeAnnealedEditBudget(reg.round, reg.totalRounds, {
		minEdits: reg.minEdits,
		maxEdits: reg.maxEdits,
	});
	const editCount = params.editCount ?? 1;
	const stalled = detectEvolutionStall(reg.history, reg.stallWindowRounds ?? 3, reg.selection?.noiseDelta ?? 0);
	const structuralNovelty = computeStructuralNovelty(params.components ?? [], reg.history);
	const falsified =
		reg.rejectFalsifiedHypotheses !== false && params.hypothesisKey
			? findFalsifiedHypothesis(params.hypothesisKey, reg.history)
			: null;
	const leakageScreen = screenRsiCandidateLeakage(nextContent, {
		baselineText: baselineContent,
		forbiddenBenchmarkTokens: reg.forbiddenBenchmarkTokens,
	});
	const pruningTargets = identifyPrunableComponents(reg.history, reg.activeComponents, reg.pruneWindowRounds ?? 4);
	const report: RsiRegularizationReport = {
		editBudget,
		stalled,
		structuralNovelty,
		falsifiedMatchGenerationId: falsified?.generationId ?? null,
		leakageScreen,
		selection: null,
		pruningTargets,
	};
	const rejectReason =
		editCount > editBudget
			? `candidate editCount ${editCount} exceeds annealed RRSI budget ${editBudget}`
			: falsified
				? `hypothesis already falsified in generation ${falsified.generationId}`
				: !leakageScreen.passed
					? leakageScreen.reason
					: null;
	return { report, rejectReason };
}
