import type { DurableGoalSnapshot } from "./durable-goal.ts";
import type { LockedPathSnapshot } from "./goal-locks.ts";
import type {
	GoalAcceptanceResult,
	GoalVerifier,
	GoalVerifierOptions,
	GoalWorkspaceState,
} from "./goal-verification.ts";

export type GoalVerifierFactory = (options: GoalVerifierOptions) => GoalVerifier;

export interface GoalCheckOutcome {
	readonly command: string;
	readonly result: GoalAcceptanceResult;
	/** The goal after the check; a passing check has attached its receipt as evidence. */
	readonly goal: DurableGoalSnapshot;
}

export interface TrustedReceipt {
	readonly goalKey: string;
	readonly checkId: string;
	readonly contractRevision: number;
	readonly contractDigest: string;
	readonly digest: string;
	readonly workspace: GoalWorkspaceState;
}

/** The approved check of one goal; the revision rises on every change or withdrawal. */
export interface CheckContract {
	readonly command: string | undefined;
	readonly revision: number;
	readonly digest: string;
	/** Spec 104: tools this check explicitly declared it needs (never inferred); empty when none. */
	readonly requiredTools: readonly string[];
	/** Whether the latest completed (non-aborted) run of this revision passed. */
	readonly latestPassed?: boolean;
	/** Files hashed when the user approved the check; a pass after any of them changed is refused. */
	readonly locked?: LockedPathSnapshot;
}
