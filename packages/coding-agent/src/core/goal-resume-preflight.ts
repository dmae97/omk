/**
 * Spec 121 H3: opt-in resume preflight for durable goals (`OMK_GOAL_RESUME_PREFLIGHT=1`).
 *
 * Separates observed runtime facts from prior goal plan/approval state before `/goal resume`.
 * Never restores a smoke-command approval across restart and never re-executes task side effects.
 */
import { computeDurableGoalGeneration, DurableGoalError, type DurableGoalSnapshot } from "./durable-goal.ts";
import { captureGoalWorkspace, type GoalWorkspaceState } from "./goal-verification.ts";

export const RESUME_PREFLIGHT_SCHEMA_VERSION = "omk.goal.resume-preflight.v1" as const;

export type ResumePreflightFindingCode =
	| "workspace-drifted"
	| "workspace-incomplete"
	| "missing-tools"
	| "approval-not-restored"
	| "approval-revoked"
	| "stale-receipt"
	| "historical-checkpoint"
	| "unknown-side-effect"
	| "lingering-child-process"
	| "model-changed";

export type ResumePreflightSeverity = "blocker" | "advisory";

export interface ResumePreflightFinding {
	readonly code: ResumePreflightFindingCode;
	readonly severity: ResumePreflightSeverity;
	readonly detail: string;
}

export interface ResumePreflightObservedState {
	readonly workspace: GoalWorkspaceState;
	readonly availableTools?: readonly string[];
	readonly activeModelId?: string;
	readonly activeChildCount?: number;
	readonly unknownSideEffectIds?: readonly string[];
}

export interface ResumePreflightReceiptRef {
	readonly id: string;
	readonly digest: string;
	readonly goalGeneration: string;
}

export interface ResumePreflightPriorState {
	readonly workspaceSha256?: string;
	readonly requiredTools?: readonly string[];
	readonly expectedModelId?: string;
	readonly hadApprovedSmokeCommand?: boolean;
	readonly approvalRevoked?: boolean;
	readonly receiptIds?: readonly ResumePreflightReceiptRef[];
}

export interface ResumePreflightInput {
	readonly goal: DurableGoalSnapshot;
	readonly observed: ResumePreflightObservedState;
	readonly prior?: ResumePreflightPriorState;
	readonly currentApprovedCommand?: string;
	readonly receiptMatches?: (receiptId: string, digest: string) => boolean;
	/** Explicit operator acknowledgment (`/goal resume --ack`) downgrades reviewable blockers to advisories. */
	readonly acknowledged?: boolean;
}

export interface ResumePreflightReport {
	readonly schemaVersion: typeof RESUME_PREFLIGHT_SCHEMA_VERSION;
	readonly goalId: string;
	readonly goalGeneration: string;
	readonly verdict: "ready" | "blocked";
	readonly reexecuteEffects: false;
	readonly approvalRestored: false;
	readonly findings: readonly ResumePreflightFinding[];
	readonly observed: ResumePreflightObservedState;
}

/** Explicit opt-in flag (`OMK_GOAL_RESUME_PREFLIGHT=1`); default off keeps G0 resume unchanged. */
export function goalResumePreflightEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OMK_GOAL_RESUME_PREFLIGHT?.trim() === "1";
}

export function evaluateGoalResumePreflight(input: ResumePreflightInput): ResumePreflightReport {
	const { goal, observed, prior = {}, currentApprovedCommand, receiptMatches, acknowledged = false } = input;
	const reviewableSeverity: ResumePreflightSeverity = acknowledged ? "advisory" : "blocker";
	const goalGeneration = computeDurableGoalGeneration(goal);
	const findings: ResumePreflightFinding[] = [];

	if (observed.workspace.completeness !== "complete") {
		findings.push({
			code: "workspace-incomplete",
			severity: "blocker",
			detail: `workspace scope is incomplete (${observed.workspace.completeness})`,
		});
	} else if (prior.workspaceSha256 !== undefined && observed.workspace.sha256 !== prior.workspaceSha256) {
		findings.push({
			code: "workspace-drifted",
			severity: reviewableSeverity,
			detail: "workspace digest changed since prior observation",
		});
	}

	const requiredTools = prior.requiredTools ?? [];
	if (requiredTools.length > 0) {
		const available = observed.availableTools === undefined ? undefined : new Set(observed.availableTools);
		const missing =
			available === undefined ? [...requiredTools] : requiredTools.filter((tool) => !available.has(tool));
		if (missing.length > 0) {
			findings.push({
				code: "missing-tools",
				severity: "blocker",
				detail:
					available === undefined
						? `tool inventory unobserved; required tools: ${missing.join(", ")}`
						: `missing required tools: ${missing.join(", ")}`,
			});
		}
	}

	if (prior.approvalRevoked) {
		findings.push({
			code: "approval-revoked",
			severity: reviewableSeverity,
			detail: "prior approval was revoked; re-approve explicitly before resuming",
		});
	}

	if (prior.hadApprovedSmokeCommand && currentApprovedCommand === undefined) {
		findings.push({
			code: "approval-not-restored",
			severity: "blocker",
			detail: "smoke-command approval is not restored on restart; run /goal verify <command>",
		});
	}

	const staleReceipts = (prior.receiptIds ?? []).filter(
		(ref) =>
			ref.goalGeneration !== goalGeneration || (receiptMatches !== undefined && !receiptMatches(ref.id, ref.digest)),
	);
	if (staleReceipts.length > 0) {
		findings.push({
			code: "stale-receipt",
			severity: "blocker",
			detail: `${staleReceipts.length} prior receipt(s) no longer match the current goal generation`,
		});
	}

	if (goal.checkpoint !== undefined && goal.checkpoint.goalGeneration !== goalGeneration) {
		findings.push({
			code: "historical-checkpoint",
			severity: "advisory",
			detail: "stored checkpoint belongs to an earlier goal generation (reverify)",
		});
	}

	const unknownEffects = observed.unknownSideEffectIds ?? [];
	if (unknownEffects.length > 0) {
		findings.push({
			code: "unknown-side-effect",
			severity: reviewableSeverity,
			detail: `unresolved side effects require inspection (${unknownEffects.length})`,
		});
	}

	if ((observed.activeChildCount ?? 0) > 0) {
		findings.push({
			code: "lingering-child-process",
			severity: "blocker",
			detail: `${observed.activeChildCount} child process(es) still active`,
		});
	}

	if (
		prior.expectedModelId !== undefined &&
		observed.activeModelId !== undefined &&
		observed.activeModelId !== prior.expectedModelId
	) {
		findings.push({
			code: "model-changed",
			severity: "advisory",
			detail: `active model changed from ${prior.expectedModelId} to ${observed.activeModelId}`,
		});
	}

	const blocked = findings.some((finding) => finding.severity === "blocker");
	return {
		schemaVersion: RESUME_PREFLIGHT_SCHEMA_VERSION,
		goalId: goal.ref.id,
		goalGeneration,
		verdict: blocked ? "blocked" : "ready",
		reexecuteEffects: false,
		approvalRestored: false,
		findings,
		observed,
	};
}

export function formatResumePreflightReport(report: ResumePreflightReport): string {
	const observedParts = [
		`workspace=${report.observed.workspace.completeness}:${report.observed.workspace.sha256.slice(0, 12)}`,
		...(report.observed.activeModelId ? [`model=${report.observed.activeModelId}`] : []),
		...(report.observed.activeChildCount !== undefined ? [`children=${report.observed.activeChildCount}`] : []),
	];
	const lines = [
		`Resume preflight (${report.goalId})`,
		`verdict: ${report.verdict}`,
		`Observed: ${observedParts.join(" | ")}`,
	];
	if (report.findings.length === 0) {
		lines.push("Findings: none");
	} else {
		lines.push("Findings:");
		for (const finding of report.findings) {
			lines.push(`- [${finding.severity}] ${finding.code}: ${finding.detail}`);
		}
	}
	return lines.join("\n");
}

export interface GoalResumePreflightRunOptions {
	readonly goal: DurableGoalSnapshot;
	readonly cwd: string;
	readonly currentApprovedCommand?: string;
	readonly prior?: ResumePreflightPriorState;
	readonly availableTools?: readonly string[];
	readonly activeModelId?: string;
	readonly activeChildCount?: number;
	readonly unknownSideEffectIds?: readonly string[];
	readonly captureWorkspace?: (cwd: string) => GoalWorkspaceState;
	readonly receiptMatches?: (receiptId: string, digest: string) => boolean;
	readonly acknowledged?: boolean;
}

/** Run opt-in H3 resume preflight; inert when `OMK_GOAL_RESUME_PREFLIGHT` is off. */
export function assertGoalResumePreflight(
	options: GoalResumePreflightRunOptions,
	env: NodeJS.ProcessEnv = process.env,
): ResumePreflightReport | undefined {
	if (!goalResumePreflightEnabled(env)) return undefined;
	const capture = options.captureWorkspace ?? captureGoalWorkspace;
	const report = evaluateGoalResumePreflight({
		goal: options.goal,
		observed: {
			workspace: capture(options.cwd),
			availableTools: options.availableTools,
			activeModelId: options.activeModelId,
			activeChildCount: options.activeChildCount,
			unknownSideEffectIds: options.unknownSideEffectIds,
		},
		prior: options.prior,
		currentApprovedCommand: options.currentApprovedCommand,
		receiptMatches: options.receiptMatches,
		acknowledged: options.acknowledged,
	});
	if (report.verdict === "blocked") {
		throw new DurableGoalError("evidence-required", formatResumePreflightReport(report));
	}
	return report;
}
