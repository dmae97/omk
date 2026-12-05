/**
 * Bounded finite model checker for learned router bias snapshots (N23).
 *
 * Candidate space: `RouterBiasSnapshot` cells (`<= maxCells`) with discrete `biasSteps ∈ {-2,-1,0,1,2}`.
 * State/transition space: cell × confidence mode (`high`, `low`, `fallback`) × thinking-level ladders,
 * plus non-transferable approval and abort-to-parent rollback transitions.
 */

import { createHash } from "node:crypto";
import type { ThinkingLevel } from "omk-agent-core";
import { BIAS_MAX_STEPS, isRouterBiasSnapshot } from "../core/reasoning-router-bias.ts";
import {
	computeRouterBiasPolicyHash,
	type RouterBiasApplyContext,
	type RouterBiasApplyDecision,
	type RouterBiasPolicyApproval,
	rollbackRouterBiasPolicy,
	verifyApprovedRouterBiasSnapshot,
} from "../core/reasoning-router-bias-policy.ts";
import {
	type ClassifierVerdictV4,
	resolveThinkingLevelV4WithUncertainty,
	type TaskClassV4,
} from "../core/reasoning-router-v4.ts";
import type {
	BiasSnapshotVerificationResult,
	BiasSnapshotVerifierConfig,
	BiasVerificationCounterexample,
} from "./bias-snapshot-verifier-types.ts";

export type {
	BiasSnapshotVerificationResult,
	BiasSnapshotVerifierConfig,
	BiasVerificationCounterexample,
	BiasVerificationViolationKind,
} from "./bias-snapshot-verifier-types.ts";

const LEVEL_RANK: Record<ThinkingLevel, number> = {
	off: 0,
	minimal: 1,
	low: 2,
	medium: 3,
	high: 4,
	xhigh: 5,
	max: 6,
	ultra: 7,
};
const ZERO_SCORES: Readonly<Record<TaskClassV4, number>> = {
	trivial: 0,
	"simple-edit": 0,
	"code-gen": 0,
	debug: 0,
	refactor: 0,
	review: 0,
	plan: 0,
};

export const DEFAULT_VERIFIER_MAX_CELLS = 64;
export const DEFAULT_VERIFIER_LADDERS: readonly (readonly ThinkingLevel[])[] = [
	["minimal", "low", "medium", "high", "xhigh"],
	["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
];
function makeVerdict(taskClass: TaskClassV4, mode: "high" | "low" | "fallback"): ClassifierVerdictV4 {
	return {
		taskClass,
		scores: ZERO_SCORES,
		runnerUp: null,
		margin: mode === "high" ? 5 : 0,
		confidence: mode === "high" ? 0.95 : 0.2,
		confidenceBand: mode === "low" ? "low" : "high",
		tieBreak: false,
		fallbackReason: mode === "fallback" ? "default" : null,
		suppressedFeatureIds: [],
		compoundIntent: false,
		secondClauseIntent: null,
	};
}

export function verifyRouterBiasSnapshotBounded(
	snapshot: unknown,
	config: BiasSnapshotVerifierConfig,
): BiasSnapshotVerificationResult {
	const maxCells = config.maxCells ?? DEFAULT_VERIFIER_MAX_CELLS;
	const ladders = config.availableLadders ?? DEFAULT_VERIFIER_LADDERS;
	const counterexamples: BiasVerificationCounterexample[] = [];
	const baseMeta = { specVersion: config.specVersion, parentPolicyHash: config.parentPolicyHash, scope: config.scope };
	if (!isRouterBiasSnapshot(snapshot)) {
		return {
			...baseMeta,
			verified: false,
			policyContentHash: null,
			statesChecked: 0,
			transitionsChecked: 0,
			counterexamples: [{ kind: "malformed_snapshot", detail: "snapshot failed strict schema validation" }],
			verificationDigest: null,
		};
	}
	const policyContentHash = computeRouterBiasPolicyHash(snapshot);
	if (snapshot.biasCells.length > maxCells) {
		counterexamples.push({ kind: "cell_bound_exceeded", detail: `cells=${snapshot.biasCells.length} > ${maxCells}` });
	}
	let statesChecked = 0;
	for (const cell of snapshot.biasCells) {
		if (Math.abs(cell.biasSteps) > BIAS_MAX_STEPS) {
			counterexamples.push({ kind: "bias_out_of_range", detail: `${cell.predictedClass}|${cell.biasSteps}` });
			continue;
		}
		const laneType = cell.laneType === "none" ? undefined : cell.laneType;
		for (const ladder of ladders) {
			const allowedSet = new Set(ladder);
			const highLevel = resolveThinkingLevelV4WithUncertainty(
				makeVerdict(cell.predictedClass, "high"),
				ladder,
				laneType,
				cell.biasSteps,
			);
			statesChecked += 1;
			if (!allowedSet.has(highLevel)) {
				counterexamples.push({
					kind: "disallowed_thinking_level",
					detail: `${cell.predictedClass}|high=${highLevel}`,
				});
			}
			for (const mode of ["low", "fallback"] as const) {
				const verdict = makeVerdict(cell.predictedClass, mode);
				const baseFloor = resolveThinkingLevelV4WithUncertainty(verdict, ladder, laneType, 0);
				const candLevel = resolveThinkingLevelV4WithUncertainty(verdict, ladder, laneType, cell.biasSteps);
				statesChecked += 1;
				if (!allowedSet.has(candLevel)) {
					counterexamples.push({
						kind: "disallowed_thinking_level",
						detail: `${cell.predictedClass}|${mode}=${candLevel}`,
					});
				}
				if (LEVEL_RANK[candLevel] < LEVEL_RANK[highLevel]) {
					counterexamples.push({
						kind: "uncertainty_monotonicity_violated",
						detail: `${cell.predictedClass}|${mode} ${candLevel} < ${highLevel}`,
					});
				}
				if (LEVEL_RANK[candLevel] < LEVEL_RANK[baseFloor]) {
					counterexamples.push({
						kind: "uncertainty_floor_violated",
						detail: `${cell.predictedClass}|${mode} bias=${cell.biasSteps} ${candLevel} < floor=${baseFloor}`,
					});
				}
			}
		}
	}

	let transitionsChecked = 0;
	const baseCtx: RouterBiasApplyContext = {
		expectedParentPolicyHash: config.parentPolicyHash,
		expectedScope: config.scope,
		expectedSpecVersion: config.specVersion,
		expectedEvaluatorVersion: config.evaluatorVersion,
		rollbackSnapshot: config.rollbackSnapshot ?? null,
	};
	const wrongHash = `${policyContentHash.startsWith("0") ? "1" : "0"}${policyContentHash.slice(1)}`;
	const validApproval: RouterBiasPolicyApproval = {
		schemaVersion: "router-bias-approval/v1",
		policyContentHash,
		parentPolicyHash: config.parentPolicyHash,
		scope: config.scope,
		specVersion: config.specVersion,
		evaluatorVersion: config.evaluatorVersion,
		approvalEvidenceDigest: "0".repeat(64),
		approved: true,
	};
	for (const [label, forged] of [
		["wrong_candidate_hash", { ...validApproval, policyContentHash: wrongHash }],
		["wrong_spec_version", { ...validApproval, specVersion: `${config.specVersion}-other` }],
		["wrong_parent_hash", { ...validApproval, parentPolicyHash: wrongHash }],
		["wrong_scope", { ...validApproval, scope: `${config.scope}-other` }],
	] as const) {
		transitionsChecked += 1;
		const decision = verifyApprovedRouterBiasSnapshot(snapshot, forged, baseCtx);
		if (decision.allowed || decision.activePolicyHash !== config.parentPolicyHash) {
			counterexamples.push({ kind: "approval_transfer_allowed", detail: `transition=${label}` });
		}
	}
	transitionsChecked += 1;
	const rolledBack = rollbackRouterBiasPolicy(config.parentPolicyHash, config.rollbackSnapshot ?? null);
	if (
		rolledBack.activePolicyHash !== config.parentPolicyHash ||
		rolledBack.appliedSnapshot !== (config.rollbackSnapshot ?? null)
	) {
		counterexamples.push({ kind: "rollback_failed", detail: `parent=${config.parentPolicyHash}` });
	}
	const verified = counterexamples.length === 0;
	const verificationDigest = verified
		? createHash("sha256")
				.update(
					JSON.stringify({
						schema: "bias-snapshot-verification/v1",
						policyContentHash,
						...baseMeta,
						statesChecked,
						transitionsChecked,
					}),
					"utf8",
				)
				.digest("hex")
		: null;
	return {
		...baseMeta,
		verified,
		policyContentHash,
		statesChecked,
		transitionsChecked,
		counterexamples,
		verificationDigest,
	};
}

export function verifyAndApplyRouterBiasSnapshot(
	snapshot: unknown,
	approval: unknown,
	context: Omit<RouterBiasApplyContext, "requiredVerificationDigest">,
	verifierOptions?: Pick<BiasSnapshotVerifierConfig, "maxCells" | "availableLadders">,
): { readonly verification: BiasSnapshotVerificationResult; readonly decision: RouterBiasApplyDecision } {
	const verification = verifyRouterBiasSnapshotBounded(snapshot, {
		specVersion: context.expectedSpecVersion,
		parentPolicyHash: context.expectedParentPolicyHash,
		scope: context.expectedScope,
		evaluatorVersion: context.expectedEvaluatorVersion,
		rollbackSnapshot: context.rollbackSnapshot ?? null,
		maxCells: verifierOptions?.maxCells,
		availableLadders: verifierOptions?.availableLadders,
	});
	if (!verification.verified || !verification.verificationDigest) {
		return {
			verification,
			decision: {
				allowed: false,
				activePolicyHash: context.expectedParentPolicyHash,
				candidatePolicyHash: verification.policyContentHash,
				appliedSnapshot: context.rollbackSnapshot ?? null,
				blockers: ["verification_digest_mismatch"],
			},
		};
	}
	return {
		verification,
		decision: verifyApprovedRouterBiasSnapshot(snapshot, approval, {
			...context,
			requiredVerificationDigest: verification.verificationDigest,
		}),
	};
}
