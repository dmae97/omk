import type { ThinkingLevel } from "omk-agent-core";
import type { RouterBiasSnapshot } from "../core/reasoning-router-bias.ts";

export interface BiasSnapshotVerifierConfig {
	readonly specVersion: string;
	readonly parentPolicyHash: string;
	readonly scope: string;
	readonly evaluatorVersion: string;
	readonly maxCells?: number;
	readonly availableLadders?: readonly (readonly ThinkingLevel[])[];
	readonly rollbackSnapshot?: RouterBiasSnapshot | null;
}

export type BiasVerificationViolationKind =
	| "malformed_snapshot"
	| "cell_bound_exceeded"
	| "bias_out_of_range"
	| "disallowed_thinking_level"
	| "uncertainty_monotonicity_violated"
	| "uncertainty_floor_violated"
	| "approval_transfer_allowed"
	| "rollback_failed";

export interface BiasVerificationCounterexample {
	readonly kind: BiasVerificationViolationKind;
	readonly detail: string;
}

export interface BiasSnapshotVerificationResult {
	readonly verified: boolean;
	readonly policyContentHash: string | null;
	readonly specVersion: string;
	readonly parentPolicyHash: string;
	readonly scope: string;
	readonly statesChecked: number;
	readonly transitionsChecked: number;
	readonly counterexamples: readonly BiasVerificationCounterexample[];
	readonly verificationDigest: string | null;
}
