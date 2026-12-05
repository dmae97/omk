/**
 * Frozen-task promotion evaluation for reasoning-router policies (N20).
 *
 * Keeps the 210/210 classification gold set (168 held-in + 42 holdout) as a strict
 * zero-regression guard, and judges genuine improvement on a separate frozen task
 * benchmark using attributed execution evidence (N22):
 * - verified completion rate;
 * - false-completion count (never allowed to regress);
 * - retry-inclusive comparable cost & latency (respecting N28 unknown pricing);
 * - N23 bounded formal verification digest + explicit approval.
 */

import type { RouterExecutionAttributionSummary } from "./reasoning-router-execution-evidence.ts";

export interface GoldRegressionSummary {
	readonly heldInBaselineCorrect: number;
	readonly heldInCandidateCorrect: number;
	readonly heldInTotal: number;
	readonly holdoutBaselineCorrect: number;
	readonly holdoutCandidateCorrect: number;
	readonly holdoutTotal: number;
}

export interface RouterTaskPromotionEvidence {
	readonly baselineKind: "frozen_reference" | "ad_hoc";
	readonly goldRegression: GoldRegressionSummary;
	readonly frozenTasks: {
		readonly baseline: RouterExecutionAttributionSummary;
		readonly candidate: RouterExecutionAttributionSummary;
	};
	readonly policyContentHash: string | null;
	readonly verificationDigest: string | null;
	readonly humanApproved: boolean;
}

export interface RouterTaskPromotionPolicy {
	readonly minFrozenTasks: number;
	readonly maxCostRatio: number;
	readonly maxLatencyRatio: number;
	readonly requireFrozenBaseline: boolean;
	readonly requireVerificationDigest: boolean;
	readonly requireHumanApproval: boolean;
	readonly forbidHoldoutContamination: boolean;
}

export type RouterTaskPromotionBlocker =
	| "malformed_evidence"
	| "baseline_not_frozen"
	| "gold_held_in_regression"
	| "gold_holdout_regression"
	| "insufficient_frozen_tasks"
	| "holdout_contamination"
	| "false_completion_regression"
	| "verified_completion_regression"
	| "cost_ceiling_exceeded"
	| "latency_ceiling_exceeded"
	| "unknown_pricing_cost_claim"
	| "no_measured_improvement"
	| "verification_missing"
	| "human_approval_missing";

export interface RouterTaskPromotionVerdict {
	readonly promote: boolean;
	readonly blockers: readonly RouterTaskPromotionBlocker[];
	readonly metrics: {
		readonly baselinePassRate: number;
		readonly candidatePassRate: number;
		readonly baselineFalseCompletions: number;
		readonly candidateFalseCompletions: number;
		readonly baselineCostPerTaskUsd: number | null;
		readonly candidateCostPerTaskUsd: number | null;
		readonly baselineMeanLatencyMs: number;
		readonly candidateMeanLatencyMs: number;
	};
}

export const DEFAULT_ROUTER_TASK_PROMOTION_POLICY: RouterTaskPromotionPolicy = {
	minFrozenTasks: 10,
	maxCostRatio: 1.05,
	maxLatencyRatio: 1.1,
	requireFrozenBaseline: true,
	requireVerificationDigest: true,
	requireHumanApproval: true,
	forbidHoldoutContamination: true,
};

function isFiniteNonNeg(n: number): boolean {
	return Number.isFinite(n) && n >= 0;
}

function comparableCostPerTask(summary: RouterExecutionAttributionSummary): number | null {
	if (summary.acceptedAttempts === 0) return null;
	if (summary.unknownPricingAttempts > 0 || summary.comparableCostAttempts !== summary.acceptedAttempts) return null;
	return summary.comparableCostUsd / summary.acceptedAttempts;
}

export function evaluateRouterTaskPromotion(
	evidence: RouterTaskPromotionEvidence,
	policy: RouterTaskPromotionPolicy = DEFAULT_ROUTER_TASK_PROMOTION_POLICY,
): RouterTaskPromotionVerdict {
	const { goldRegression, frozenTasks } = evidence;
	const base = frozenTasks.baseline;
	const cand = frozenTasks.candidate;

	const baselinePassRate = base.acceptedAttempts > 0 ? base.verifiedPasses / base.acceptedAttempts : 0;
	const candidatePassRate = cand.acceptedAttempts > 0 ? cand.verifiedPasses / cand.acceptedAttempts : 0;
	const baselineCostPerTaskUsd = comparableCostPerTask(base);
	const candidateCostPerTaskUsd = comparableCostPerTask(cand);

	const metrics = {
		baselinePassRate,
		candidatePassRate,
		baselineFalseCompletions: base.falseCompletions,
		candidateFalseCompletions: cand.falseCompletions,
		baselineCostPerTaskUsd,
		candidateCostPerTaskUsd,
		baselineMeanLatencyMs: base.meanLatencyMs,
		candidateMeanLatencyMs: cand.meanLatencyMs,
	};

	const malformed =
		!isFiniteNonNeg(goldRegression.heldInBaselineCorrect) ||
		!isFiniteNonNeg(goldRegression.heldInCandidateCorrect) ||
		!isFiniteNonNeg(goldRegression.heldInTotal) ||
		!isFiniteNonNeg(goldRegression.holdoutBaselineCorrect) ||
		!isFiniteNonNeg(goldRegression.holdoutCandidateCorrect) ||
		!isFiniteNonNeg(goldRegression.holdoutTotal) ||
		!isFiniteNonNeg(base.acceptedAttempts) ||
		!isFiniteNonNeg(cand.acceptedAttempts);

	if (malformed) {
		return { promote: false, blockers: ["malformed_evidence"], metrics };
	}

	const blockers: RouterTaskPromotionBlocker[] = [];

	if (policy.requireFrozenBaseline && evidence.baselineKind !== "frozen_reference") {
		blockers.push("baseline_not_frozen");
	}
	if (goldRegression.heldInCandidateCorrect < goldRegression.heldInBaselineCorrect) {
		blockers.push("gold_held_in_regression");
	}
	if (goldRegression.holdoutCandidateCorrect < goldRegression.holdoutBaselineCorrect) {
		blockers.push("gold_holdout_regression");
	}
	if (base.acceptedAttempts < policy.minFrozenTasks || cand.acceptedAttempts < policy.minFrozenTasks) {
		blockers.push("insufficient_frozen_tasks");
	}
	if (policy.forbidHoldoutContamination && (base.holdoutMismatchDropped > 0 || cand.holdoutMismatchDropped > 0)) {
		blockers.push("holdout_contamination");
	}
	if (cand.falseCompletions > base.falseCompletions) {
		blockers.push("false_completion_regression");
	}
	if (candidatePassRate < baselinePassRate) {
		blockers.push("verified_completion_regression");
	}

	if (
		baselineCostPerTaskUsd !== null &&
		candidateCostPerTaskUsd !== null &&
		baselineCostPerTaskUsd > 0 &&
		candidateCostPerTaskUsd > baselineCostPerTaskUsd * policy.maxCostRatio
	) {
		blockers.push("cost_ceiling_exceeded");
	}
	if (base.meanLatencyMs > 0 && cand.meanLatencyMs > base.meanLatencyMs * policy.maxLatencyRatio) {
		blockers.push("latency_ceiling_exceeded");
	}

	const improvedPassRate = candidatePassRate > baselinePassRate;
	const improvedFalseCompletions = cand.falseCompletions < base.falseCompletions;
	const improvedConfirmedCost =
		baselineCostPerTaskUsd !== null &&
		candidateCostPerTaskUsd !== null &&
		candidateCostPerTaskUsd < baselineCostPerTaskUsd;
	const improvedLatency = base.meanLatencyMs > 0 && cand.meanLatencyMs < base.meanLatencyMs;

	if (!improvedPassRate && !improvedFalseCompletions && !improvedConfirmedCost && !improvedLatency) {
		if (cand.unknownPricingAttempts > 0 || base.unknownPricingAttempts > 0) {
			blockers.push("unknown_pricing_cost_claim");
		}
		blockers.push("no_measured_improvement");
	}

	if (policy.requireVerificationDigest && (!evidence.verificationDigest || !evidence.policyContentHash)) {
		blockers.push("verification_missing");
	}
	if (policy.requireHumanApproval && !evidence.humanApproved) {
		blockers.push("human_approval_missing");
	}

	return {
		promote: blockers.length === 0,
		blockers,
		metrics,
	};
}
