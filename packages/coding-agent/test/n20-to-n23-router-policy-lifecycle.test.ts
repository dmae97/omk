import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildGoldRegressionSummary, replayGoldSet } from "../scripts/reasoning-router/promote-weights.ts";
import {
	compileBiasSnapshot,
	getBiasStepsForCell,
	parseRouterBiasSnapshot,
} from "../src/core/reasoning-router-bias.ts";
import {
	BASELINE_ROUTER_POLICY_HASH,
	computeRouterBiasPolicyHash,
	parseApprovedRouterBiasEnvelope,
	type RouterBiasApplyContext,
	type RouterBiasPolicyApproval,
	rollbackRouterBiasPolicy,
	verifyApprovedRouterBiasSnapshot,
} from "../src/core/reasoning-router-bias-policy.ts";
import {
	attributeRouterExecutionEvidence,
	ROUTER_EXECUTION_EVIDENCE_SCHEMA_VERSION,
	type RouterExecutionEvidenceRecord,
} from "../src/core/reasoning-router-execution-evidence.ts";
import { summarizeReplayStability } from "../src/core/reasoning-router-replay-stability.ts";
import { evaluateRouterTaskPromotion } from "../src/core/reasoning-router-task-promotion.ts";
import { DEFAULT_WEIGHTS_V4 } from "../src/core/reasoning-router-v4-weights.ts";
import type { RouterFeedbackRecord } from "../src/core/router-feedback-collector.ts";
import {
	verifyAndApplyRouterBiasSnapshot,
	verifyRouterBiasSnapshotBounded,
} from "../src/metacognition/bias-snapshot-verifier.ts";

function makeUpOverrideFeedback(count: number): RouterFeedbackRecord[] {
	return Array.from({ length: count }, () => ({
		routerVersion: "v4" as const,
		laneType: "none" as const,
		predictedClass: "debug" as const,
		resolvedLevel: "low" as const,
		acceptedLevel: "high" as const,
		signal: "s1-override" as const,
		outcome: "up" as const,
		lenBucket: 1 as const,
		hadFence: false,
		hadDiff: false,
	}));
}

function sha256(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("N21–N23 & N20: router policy binding, attribution, bounded verification, and frozen-task promotion", () => {
	const baseApplyContext: Omit<RouterBiasApplyContext, "requiredVerificationDigest"> = {
		expectedParentPolicyHash: BASELINE_ROUTER_POLICY_HASH,
		expectedScope: "repo:omk/main",
		expectedSpecVersion: "bias-spec/v1",
		expectedEvaluatorVersion: "task-eval/v1",
		rollbackSnapshot: null,
	};

	it("N21: rejects bias tampering (+2 -> -2) even when sourceRecordDigest is unchanged", () => {
		const compiled = compileBiasSnapshot(makeUpOverrideFeedback(5));
		expect(compiled.biasCells).toHaveLength(1);
		expect(compiled.biasCells[0].biasSteps).toBe(2);

		const policyContentHash = computeRouterBiasPolicyHash(compiled);
		const approval: RouterBiasPolicyApproval = {
			schemaVersion: "router-bias-approval/v1",
			policyContentHash,
			parentPolicyHash: BASELINE_ROUTER_POLICY_HASH,
			scope: "repo:omk/main",
			specVersion: "bias-spec/v1",
			evaluatorVersion: "task-eval/v1",
			approvalEvidenceDigest: sha256("approval-bundle-1"),
			approved: true,
		};

		const cleanDecision = verifyApprovedRouterBiasSnapshot(compiled, approval, baseApplyContext);
		expect(cleanDecision.allowed).toBe(true);
		expect(cleanDecision.activePolicyHash).toBe(policyContentHash);

		const tampered = {
			...compiled,
			biasCells: [{ ...compiled.biasCells[0], biasSteps: -2 as const }],
		};
		expect(parseRouterBiasSnapshot(JSON.stringify(tampered))).not.toBeNull();
		const tamperedDecision = parseApprovedRouterBiasEnvelope(
			JSON.stringify({ snapshot: tampered, approval }),
			baseApplyContext,
		);
		expect(tamperedDecision.allowed).toBe(false);
		expect(tamperedDecision.blockers).toContain("policy_hash_mismatch");
		expect(tamperedDecision.activePolicyHash).toBe(BASELINE_ROUTER_POLICY_HASH);
		expect(tamperedDecision.appliedSnapshot).toBeNull();
	});

	it("N23: finite model checker rejects negative bias that violates uncertainty floor and enforces digest before apply", () => {
		const compiled = compileBiasSnapshot(makeUpOverrideFeedback(5));
		const safeVerification = verifyRouterBiasSnapshotBounded(compiled, {
			specVersion: baseApplyContext.expectedSpecVersion,
			parentPolicyHash: baseApplyContext.expectedParentPolicyHash,
			scope: baseApplyContext.expectedScope,
			evaluatorVersion: baseApplyContext.expectedEvaluatorVersion,
		});
		expect(safeVerification.verified).toBe(true);
		expect(safeVerification.verificationDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(safeVerification.statesChecked).toBeGreaterThan(0);
		expect(safeVerification.transitionsChecked).toBe(5);

		const unsafeDownward = {
			...compiled,
			biasCells: [{ ...compiled.biasCells[0], biasSteps: -2 as const }],
		};
		const unsafeVerification = verifyRouterBiasSnapshotBounded(unsafeDownward, {
			specVersion: baseApplyContext.expectedSpecVersion,
			parentPolicyHash: baseApplyContext.expectedParentPolicyHash,
			scope: baseApplyContext.expectedScope,
			evaluatorVersion: baseApplyContext.expectedEvaluatorVersion,
		});
		expect(unsafeVerification.verified).toBe(false);
		expect(unsafeVerification.verificationDigest).toBeNull();
		expect(unsafeVerification.counterexamples.some((c) => c.kind === "uncertainty_floor_violated")).toBe(true);

		const unsafeApproval: RouterBiasPolicyApproval = {
			schemaVersion: "router-bias-approval/v1",
			policyContentHash: computeRouterBiasPolicyHash(unsafeDownward),
			parentPolicyHash: BASELINE_ROUTER_POLICY_HASH,
			scope: "repo:omk/main",
			specVersion: "bias-spec/v1",
			evaluatorVersion: "task-eval/v1",
			approvalEvidenceDigest: sha256("forged"),
			approved: true,
		};
		const refused = verifyAndApplyRouterBiasSnapshot(unsafeDownward, unsafeApproval, baseApplyContext);
		expect(refused.decision.allowed).toBe(false);
		expect(refused.decision.activePolicyHash).toBe(BASELINE_ROUTER_POLICY_HASH);

		const validApproval: RouterBiasPolicyApproval = {
			schemaVersion: "router-bias-approval/v1",
			policyContentHash: safeVerification.policyContentHash!,
			parentPolicyHash: BASELINE_ROUTER_POLICY_HASH,
			scope: "repo:omk/main",
			specVersion: "bias-spec/v1",
			evaluatorVersion: "task-eval/v1",
			approvalEvidenceDigest: sha256("eval-proof"),
			verificationDigest: safeVerification.verificationDigest!,
			approved: true,
		};
		const applied = verifyAndApplyRouterBiasSnapshot(compiled, validApproval, baseApplyContext);
		expect(applied.decision.allowed).toBe(true);
		expect(applied.decision.activePolicyHash).toBe(safeVerification.policyContentHash);
		expect(
			getBiasStepsForCell(applied.decision.appliedSnapshot!, {
				predictedClass: "debug",
				laneType: "none",
				lenBucket: 1,
				hadFence: false,
				hadDiff: false,
			}),
		).toBe(2);

		const rolledBack = rollbackRouterBiasPolicy(BASELINE_ROUTER_POLICY_HASH, null);
		expect(rolledBack.activePolicyHash).toBe(BASELINE_ROUTER_POLICY_HASH);
		expect(rolledBack.appliedSnapshot).toBeNull();
	});

	it("N22 + N20: attributes execution evidence (dedup, stale-gen isolation, holdout guard) and promotes over 210/210 gold + frozen tasks", () => {
		const compiled = compileBiasSnapshot(makeUpOverrideFeedback(5));
		const verification = verifyRouterBiasSnapshotBounded(compiled, {
			specVersion: "bias-spec/v1",
			parentPolicyHash: BASELINE_ROUTER_POLICY_HASH,
			scope: "repo:omk/main",
			evaluatorVersion: "task-eval/v1",
		});
		expect(verification.verified).toBe(true);
		const candidateHash = verification.policyContentHash!;

		const goldRegression = buildGoldRegressionSummary(summarizeReplayStability(replayGoldSet(DEFAULT_WEIGHTS_V4)));
		expect(goldRegression.heldInBaselineCorrect).toBe(168);
		expect(goldRegression.holdoutBaselineCorrect).toBe(42);
		expect(goldRegression.heldInCandidateCorrect).toBe(168);
		expect(goldRegression.holdoutCandidateCorrect).toBe(42);

		const makeTaskRecord = (
			attemptId: string,
			activePolicyHash: string,
			verifiedOutcome: RouterExecutionEvidenceRecord["verifiedOutcome"],
			totalCostUsd: number | null,
			pricingStatus: RouterExecutionEvidenceRecord["pricingStatus"],
			latencyMs: number,
			partition: RouterExecutionEvidenceRecord["partition"] = "held-in",
		): RouterExecutionEvidenceRecord => ({
			schemaVersion: ROUTER_EXECUTION_EVIDENCE_SCHEMA_VERSION,
			attemptId,
			activePolicyHash,
			evaluationVersion: "task-eval/v1",
			workloadId: `task-${attemptId}`,
			partition,
			verifiedOutcome,
			retries: verifiedOutcome === "verified_pass" ? 0 : 1,
			totalCostUsd,
			pricingStatus,
			latencyMs,
		});

		const baselineRaw = [
			...Array.from({ length: 7 }, (_, i) =>
				makeTaskRecord(`b-${i}`, BASELINE_ROUTER_POLICY_HASH, "verified_pass", 0.05, "known", 1200),
			),
			...Array.from({ length: 2 }, (_, i) =>
				makeTaskRecord(`b-f-${i}`, BASELINE_ROUTER_POLICY_HASH, "verified_fail", 0.08, "known", 1800),
			),
			makeTaskRecord("b-fc-0", BASELINE_ROUTER_POLICY_HASH, "false_completion", 0.06, "known", 1500),
		];
		const candidateRaw = [
			...Array.from({ length: 9 }, (_, i) =>
				makeTaskRecord(`c-${i}`, candidateHash, "verified_pass", 0.05, "known", 1100),
			),
			makeTaskRecord("c-f-0", candidateHash, "verified_fail", 0.07, "known", 1600),
			makeTaskRecord("c-0", candidateHash, "verified_pass", 0.05, "known", 1100),
			makeTaskRecord("late-old", BASELINE_ROUTER_POLICY_HASH, "verified_fail", 0.1, "known", 2500),
		];

		const baseAttr = attributeRouterExecutionEvidence(baselineRaw, {
			expectedPolicyHash: BASELINE_ROUTER_POLICY_HASH,
			expectedEvaluationVersion: "task-eval/v1",
			expectedPartition: "held-in",
		});
		const candAttr = attributeRouterExecutionEvidence(candidateRaw, {
			expectedPolicyHash: candidateHash,
			expectedEvaluationVersion: "task-eval/v1",
			expectedPartition: "held-in",
		});

		expect(candAttr.summary.acceptedAttempts).toBe(10);
		expect(candAttr.summary.duplicateAttempts).toBe(1);
		expect(candAttr.summary.staleGenerationDropped).toBe(1);
		expect(candAttr.summary.holdoutMismatchDropped).toBe(0);

		const promoted = evaluateRouterTaskPromotion({
			baselineKind: "frozen_reference",
			goldRegression,
			frozenTasks: { baseline: baseAttr.summary, candidate: candAttr.summary },
			policyContentHash: candidateHash,
			verificationDigest: verification.verificationDigest,
			humanApproved: true,
		});
		expect(promoted.promote).toBe(true);
		expect(promoted.blockers).toEqual([]);
		expect(promoted.metrics.candidatePassRate).toBe(0.9);
		expect(promoted.metrics.baselinePassRate).toBe(0.7);
		expect(promoted.metrics.candidateFalseCompletions).toBe(0);

		const equalUnknownRaw = Array.from({ length: 10 }, (_, i) =>
			makeTaskRecord(
				`u-${i}`,
				candidateHash,
				i < 7 ? "verified_pass" : i < 9 ? "verified_fail" : "false_completion",
				null,
				"unknown",
				1350,
			),
		);
		const unknownAttr = attributeRouterExecutionEvidence(equalUnknownRaw, {
			expectedPolicyHash: candidateHash,
			expectedEvaluationVersion: "task-eval/v1",
			expectedPartition: "held-in",
		});
		const unknownVerdict = evaluateRouterTaskPromotion({
			baselineKind: "frozen_reference",
			goldRegression,
			frozenTasks: { baseline: baseAttr.summary, candidate: unknownAttr.summary },
			policyContentHash: candidateHash,
			verificationDigest: verification.verificationDigest,
			humanApproved: true,
		});
		expect(unknownVerdict.promote).toBe(false);
		expect(unknownVerdict.blockers).toContain("unknown_pricing_cost_claim");
		expect(unknownVerdict.blockers).toContain("no_measured_improvement");
	});
});
