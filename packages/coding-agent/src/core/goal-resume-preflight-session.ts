/**
 * Session-scoped pause snapshots and lifecycle hook for opt-in H3 resume preflight.
 * Persists pause snapshots as custom session entries so preflight survives process restarts,
 * and surfaces unresolved `outcome-unknown` autonomy stops + active child counts.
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

export const GOAL_RESUME_PREFLIGHT_SNAPSHOT_ENTRY = "goal_resume_preflight_snapshot";

interface SessionEntryLike {
	readonly type?: string;
	readonly customType?: string;
	readonly data?: unknown;
}

type PreflightCtx = {
	readonly cwd: string;
	readonly model?: { readonly id: string };
	readonly sessionManager?: {
		readonly getBranch?: () => readonly unknown[];
		readonly getEntries?: () => readonly unknown[];
	};
};
type PreflightOmk = {
	readonly getActiveTools?: () => string[];
	readonly appendEntry?: (customType: string, data?: unknown) => void;
};
type PreflightAcceptance = {
	approvedCommand(goal: DurableGoalSnapshot): string | undefined;
	requiredTools(goal: DurableGoalSnapshot): readonly string[];
};
type PreflightAutonomy = { isRevoked(goal: DurableGoalSnapshot): boolean } | undefined;

export interface GoalResumePreflightSessionHooks {
	readonly getActiveChildCount?: () => number;
	readonly getUnknownSideEffectIds?: (goal: DurableGoalSnapshot) => readonly string[];
}

export interface GoalResumePreflightLifecycleOptions {
	readonly acknowledged?: boolean;
	readonly receiptMatches?: (receiptId: string, digest: string) => boolean;
}

interface PersistedPreflightPayload {
	readonly goalKey?: unknown;
	readonly cleared?: unknown;
	readonly snapshot?: unknown;
}

function readBranchEntries(ctx: PreflightCtx): readonly SessionEntryLike[] {
	const raw = ctx.sessionManager?.getBranch?.() ?? ctx.sessionManager?.getEntries?.() ?? [];
	return raw as readonly SessionEntryLike[];
}

function parseSavedSnapshot(value: unknown): ResumePreflightPriorState | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const obj = value as Record<string, unknown>;
	return {
		...(typeof obj.workspaceSha256 === "string" ? { workspaceSha256: obj.workspaceSha256 } : {}),
		...(typeof obj.expectedModelId === "string" ? { expectedModelId: obj.expectedModelId } : {}),
		...(typeof obj.hadApprovedSmokeCommand === "boolean"
			? { hadApprovedSmokeCommand: obj.hadApprovedSmokeCommand }
			: {}),
	};
}

/** Recover the latest un-cleared persisted pause snapshot for `goalKey` across restarts. */
export function recoverPersistedPreflightSnapshot(
	entries: readonly SessionEntryLike[],
	goalKey: string,
): ResumePreflightPriorState | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== GOAL_RESUME_PREFLIGHT_SNAPSHOT_ENTRY) continue;
		const data = (entry.data ?? {}) as PersistedPreflightPayload;
		if (data.goalKey !== goalKey) continue;
		if (data.cleared === true) return undefined;
		return parseSavedSnapshot(data.snapshot);
	}
	return undefined;
}

/** Derive unresolved `outcome-unknown` stop markers since the latest resume for `goal`. */
export function collectUnresolvedUnknownSideEffects(
	entries: readonly SessionEntryLike[],
	goal: DurableGoalSnapshot,
): readonly string[] {
	const ids: string[] = [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || typeof entry.customType !== "string") continue;
		const data = (entry.data ?? {}) as {
			goalId?: unknown;
			createdAt?: unknown;
			reason?: unknown;
			round?: unknown;
			revision?: unknown;
		};
		if (data.goalId !== goal.ref.id || data.createdAt !== goal.createdAt) continue;
		if (entry.customType === "goal_autonomy_resume") break;
		if (entry.customType === "goal_autonomy_stop" && data.reason === "outcome-unknown") {
			ids.push(`outcome-unknown:r${String(data.round ?? "?")}:rev${String(data.revision ?? "?")}`);
		}
	}
	return ids;
}

export class GoalResumePreflightSession {
	private readonly snapshots = new Map<string, ResumePreflightPriorState>();
	private readonly hooks: GoalResumePreflightSessionHooks;

	constructor(hooks: GoalResumePreflightSessionHooks = {}) {
		this.hooks = hooks;
	}

	beforeLifecycle(
		kind: "pause" | "resume" | "complete" | "clear",
		goal: DurableGoalSnapshot,
		ctx: PreflightCtx,
		omk: PreflightOmk,
		acceptance: PreflightAcceptance,
		autonomy: PreflightAutonomy,
		options?: GoalResumePreflightLifecycleOptions,
	): string | undefined {
		const key = goalKeyOf(goal);
		if (kind === "clear") {
			this.snapshots.delete(key);
			if (goalResumePreflightEnabled()) {
				omk.appendEntry?.(GOAL_RESUME_PREFLIGHT_SNAPSHOT_ENTRY, { goalKey: key, cleared: true });
			}
			return undefined;
		}
		if (kind === "pause") {
			if (!goalResumePreflightEnabled()) return undefined;
			const workspace = captureGoalWorkspace(ctx.cwd);
			const snapshot: ResumePreflightPriorState = {
				workspaceSha256: workspace.completeness === "complete" ? workspace.sha256 : undefined,
				expectedModelId: ctx.model?.id,
				hadApprovedSmokeCommand: acceptance.approvedCommand(goal) !== undefined,
			};
			this.snapshots.set(key, snapshot);
			omk.appendEntry?.(GOAL_RESUME_PREFLIGHT_SNAPSHOT_ENTRY, { goalKey: key, snapshot });
			return undefined;
		}
		if (kind !== "resume") return undefined;
		if (!goalResumePreflightEnabled()) return undefined;

		const entries = readBranchEntries(ctx);
		const saved = this.snapshots.get(key) ?? recoverPersistedPreflightSnapshot(entries, key);
		const derivedUnknown = collectUnresolvedUnknownSideEffects(entries, goal);
		const hookUnknown = this.hooks.getUnknownSideEffectIds?.(goal) ?? [];
		const unknownSideEffectIds = [...new Set([...derivedUnknown, ...hookUnknown])];
		const activeChildCount = this.hooks.getActiveChildCount?.();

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
			activeChildCount,
			unknownSideEffectIds,
			receiptMatches: options?.receiptMatches,
			acknowledged: options?.acknowledged,
		});
		if (report) {
			this.snapshots.delete(key);
			omk.appendEntry?.(GOAL_RESUME_PREFLIGHT_SNAPSHOT_ENTRY, { goalKey: key, cleared: true });
		}
		return report && report.findings.length > 0 ? formatResumePreflightReport(report) : undefined;
	}
}
