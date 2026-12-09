import { rm } from "node:fs/promises";
import {
	createDurableGoal,
	DurableGoalError,
	type DurableGoalSnapshot,
	nextDurableGoalTimestamp,
} from "./durable-goal.ts";
import { parseDurableGoalCheckpointCommand } from "./durable-goal-checkpoint.ts";
import type { DurableGoalStore } from "./durable-goal-store.ts";
import type { GoalAcceptance } from "./goal-acceptance.ts";
import { deleteGoalRecallFiles } from "./goal-output-recall.ts";
import type { GoalResumePreflightSession } from "./goal-resume-preflight-session.ts";

export type GoalLifecycleKind = "pause" | "resume" | "complete" | "clear";

export function parseGoalLifecycleCommand(
	text: string,
): { readonly kind: GoalLifecycleKind; readonly acknowledged: boolean } | undefined {
	if (text === "pause" || text === "resume" || text === "complete" || text === "clear") {
		return { kind: text, acknowledged: false };
	}
	if (text === "resume --ack") {
		return { kind: "resume", acknowledged: true };
	}
	return undefined;
}

interface AckPreflightCtx {
	readonly cwd: string;
	readonly model?: { readonly id: string };
	readonly sessionManager?: {
		readonly getBranch?: () => readonly unknown[];
		readonly getEntries?: () => readonly unknown[];
	};
}

interface AckPreflightOmk {
	readonly getActiveTools?: () => string[];
	readonly appendEntry?: (customType: string, data?: unknown) => void;
}

interface AckPreflightAutonomy {
	isRevoked(goal: DurableGoalSnapshot): boolean;
}

export function runGoalLifecyclePreflight(
	session: GoalResumePreflightSession,
	kind: GoalLifecycleKind,
	acknowledged: boolean,
	goal: DurableGoalSnapshot,
	ctx: AckPreflightCtx,
	omk: AckPreflightOmk,
	acceptance: GoalAcceptance,
	autonomy: AckPreflightAutonomy | undefined,
): string | undefined {
	return session.beforeLifecycle(kind, goal, ctx, omk, acceptance, autonomy, {
		acknowledged,
		receiptMatches: (receiptId, digest) => acceptance.receiptMatches(goal, ctx.cwd, receiptId, digest),
	});
}

export async function executeGoalLifecycleCommand(params: {
	readonly session: GoalResumePreflightSession;
	readonly kind: GoalLifecycleKind;
	readonly acknowledged: boolean;
	readonly existing: DurableGoalSnapshot | null;
	readonly store: DurableGoalStore;
	readonly ctx: AckPreflightCtx & { readonly isIdle: () => boolean };
	readonly omk: AckPreflightOmk;
	readonly acceptance: GoalAcceptance;
	readonly autonomy:
		| (AckPreflightAutonomy & { resumed(g: DurableGoalSnapshot): void; forget(g: DurableGoalSnapshot): void })
		| undefined;
	readonly trustedCheckpointDigests: Set<string>;
	readonly continueGoal: (advanced: DurableGoalSnapshot, detail: string) => void;
}): Promise<{ readonly next: DurableGoalSnapshot; readonly preflight: string | undefined }> {
	const { session, kind, acknowledged, existing, store, ctx, omk, acceptance, autonomy } = params;
	if (!existing) throw new DurableGoalError("store-missing", "durable goal does not exist");
	const preflight = runGoalLifecyclePreflight(session, kind, acknowledged, existing, ctx, omk, acceptance, autonomy);
	const next =
		kind === "complete"
			? await acceptance.complete(store, existing, ctx.cwd)
			: await store.transition({ kind, ref: existing.ref }, nextDurableGoalTimestamp(existing));
	if (autonomy !== undefined && kind === "resume") {
		autonomy.resumed(next);
		if (ctx.isIdle()) params.continueGoal(next, "");
	}
	if (kind === "clear") {
		autonomy?.forget(existing);
		params.trustedCheckpointDigests.clear();
		acceptance.forget(existing);
		deleteGoalRecallFiles(ctx.cwd, existing.ref.id);
	}
	return { next, preflight };
}

export async function recordGoalCheckpointCommand(
	store: DurableGoalStore,
	existing: DurableGoalSnapshot | null,
	payload: string,
	usage: string,
	trustedCheckpointDigests: Set<string>,
	appendEntry: (customType: string, data?: unknown) => void,
): Promise<DurableGoalSnapshot> {
	if (!existing) throw new DurableGoalError("store-missing", "durable goal does not exist");
	if (payload.length === 0) throw new DurableGoalError("invalid-input", usage);
	const now = nextDurableGoalTimestamp(existing);
	const next = await store.transition(
		{ kind: "record-checkpoint", ref: existing.ref, checkpoint: parseDurableGoalCheckpointCommand(payload, now) },
		now,
	);
	const checkpoint = next.checkpoint;
	if (!checkpoint) throw new DurableGoalError("invalid-store", "durable goal journal is invalid");
	appendEntry("goal_checkpoint", {
		goalId: next.ref.id,
		goalRevision: next.ref.revision,
		checkpointDigest: checkpoint.digest,
	});
	trustedCheckpointDigests.add(checkpoint.digest);
	return next;
}

export async function createOrEditGoalCommand(
	store: DurableGoalStore,
	existing: DurableGoalSnapshot | null,
	text: string,
	cwd: string,
	goalFilePath: string,
	acceptance: GoalAcceptance,
	forgetAutonomy: ((goal: DurableGoalSnapshot) => void) | undefined,
): Promise<DurableGoalSnapshot> {
	if (existing && existing.status !== "cleared" && existing.status !== "completed") {
		return store.transition({ kind: "edit", ref: existing.ref, objective: text }, nextDurableGoalTimestamp(existing));
	}
	if (existing) {
		forgetAutonomy?.(existing);
		acceptance.forget(existing);
		deleteGoalRecallFiles(cwd, existing.ref.id);
		await rm(goalFilePath, { force: true });
	}
	return store.create(
		createDurableGoal({ id: "session", objective: text, maxRounds: 8, now: new Date().toISOString() }),
	);
}
