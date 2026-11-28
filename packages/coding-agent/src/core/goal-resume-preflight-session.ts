/**
 * Session-scoped pause snapshots and lifecycle hook for opt-in H3 resume preflight.
 * Inert when `OMK_GOAL_RESUME_PREFLIGHT` is off.
 */
import type { DurableGoalSnapshot } from "./durable-goal.ts";
import {
	assertGoalResumePreflight,
	formatResumePreflightReport,
	goalResumePreflightEnabled,
	type ResumePreflightPriorState,
} from "./goal-resume-preflight.ts";
import { captureGoalWorkspace, goalKeyOf } from "./goal-verification.ts";

type PreflightCtx = { readonly cwd: string; readonly model?: { readonly id: string } };
type PreflightAcceptance = {
	approvedCommand(goal: DurableGoalSnapshot): string | undefined;
	requiredTools(goal: DurableGoalSnapshot): readonly string[];
};
type PreflightAutonomy = { isRevoked(goal: DurableGoalSnapshot): boolean } | undefined;

export class GoalResumePreflightSession {
	private readonly snapshots = new Map<string, ResumePreflightPriorState>();

	beforeLifecycle(
		kind: "pause" | "resume" | "complete" | "clear",
		goal: DurableGoalSnapshot,
		ctx: PreflightCtx,
		omk: { readonly getActiveTools?: () => string[] },
		acceptance: PreflightAcceptance,
		autonomy: PreflightAutonomy,
	): string | undefined {
		const key = goalKeyOf(goal);
		if (kind === "clear") {
			this.snapshots.delete(key);
			return undefined;
		}
		if (kind === "pause") {
			if (!goalResumePreflightEnabled()) return undefined;
			const workspace = captureGoalWorkspace(ctx.cwd);
			this.snapshots.set(key, {
				workspaceSha256: workspace.completeness === "complete" ? workspace.sha256 : undefined,
				expectedModelId: ctx.model?.id,
				hadApprovedSmokeCommand: acceptance.approvedCommand(goal) !== undefined,
			});
			return undefined;
		}
		if (kind !== "resume") return undefined;
		const saved = this.snapshots.get(key);
		const report = assertGoalResumePreflight({
			goal,
			cwd: ctx.cwd,
			currentApprovedCommand: acceptance.approvedCommand(goal),
			prior: {
				...saved,
				requiredTools: acceptance.requiredTools(goal),
				approvalRevoked: autonomy?.isRevoked(goal) === true,
				receiptIds: goal.evidence,
			},
			availableTools: omk.getActiveTools?.(),
			activeModelId: ctx.model?.id,
		});
		if (report) this.snapshots.delete(key);
		return report && report.findings.length > 0 ? formatResumePreflightReport(report) : undefined;
	}
}
