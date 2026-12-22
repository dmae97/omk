import { getTrackedDetachedChildCount } from "../../../utils/shell.ts";
import { DurableGoalError, type DurableGoalSnapshot, nextDurableGoalTimestamp } from "../../durable-goal.ts";
import { DurableGoalStore } from "../../durable-goal-store.ts";
import { evidenceLifecycleDeleteEnabled } from "../../evidence-lifecycle.ts";
import { recoverEvidenceDeletions } from "../../evidence-lifecycle-delete.ts";
import { GoalAcceptance, type GoalVerifierFactory } from "../../goal-acceptance.ts";
import { decideGoalContinuation, goalAutonomyEnabled } from "../../goal-continuation.ts";
import { goalOutputRecallEnabled, outputRecallDir } from "../../goal-output-recall.ts";
import { rewriteRecallLinksInMessages } from "../../goal-output-recall-links.ts";
import {
	createOrEditGoalCommand,
	executeGoalLifecycleCommand,
	parseGoalLifecycleCommand,
	recordGoalCheckpointCommand,
} from "../../goal-resume-ack.ts";
import { GoalResumePreflightSession } from "../../goal-resume-preflight-session.ts";
import { type CompleteCriticFn, createGoalCriticGate } from "../../goal-verify/goal-critic-gate.ts";
import type { ExtensionAPI } from "../types.ts";
import { GoalAutonomy } from "./goal-autonomy.ts";
import { goalPath, registerGoalCompactionPin } from "./goal-compaction-pin.ts";
import { GoalAcceptanceFlow, type GoalAcceptanceTestHooks } from "./goal-controller-acceptance.ts";
import { GoalRequiredTools } from "./goal-controller-required-tools.ts";
import {
	checkpointPayload,
	continuationSeam,
	isSubagentWorkerEnv,
	renderGoal,
	unavailableWorkspaceCode,
} from "./goal-controller-text.ts";
import { registerGoalCostAccounting } from "./goal-cost-accounting.ts";

export interface GoalControllerOptions {
	/** Test seam for the acceptance-check runner. */
	readonly createVerifier?: GoalVerifierFactory;
	/** Spec 100 test-only ordering seams; never set by the built-in registration. */
	readonly testHooks?: GoalAcceptanceTestHooks;
	/** Test seam for active detached child processes checked by H3 resume preflight. */
	readonly getActiveChildCount?: () => number;
	/** Test seam for opt-in fresh-context independent critic completion (`OMK_GOAL_CRITIC=1`). */
	readonly completeCritic?: CompleteCriticFn;
}

export default function goalController(omk: ExtensionAPI, options: GoalControllerOptions = {}): void {
	if (isSubagentWorkerEnv()) return;
	const trustedCheckpointDigests = new Set<string>();
	const acceptance = new GoalAcceptance(options.createVerifier);
	const resumePreflight = new GoalResumePreflightSession({
		getActiveChildCount: options.getActiveChildCount ?? getTrackedDetachedChildCount,
	});
	const flow = new GoalAcceptanceFlow(omk, acceptance, continueGoal, options.testHooks);
	const criticGate = createGoalCriticGate(omk, acceptance, continueGoal, options.completeCritic);
	// Spec 104 (`OMK_REQUIRED_TOOLS` only): publishes the active goal's declared required tools.
	const requiredTools = new GoalRequiredTools(omk, acceptance);
	// Spec 119: only with `OMK_GOAL_AUTONOMY=1`; off adds no handler, entry or prompt change (G0).
	const autonomy = goalAutonomyEnabled() ? new GoalAutonomy(omk, acceptance) : undefined;
	registerGoalCompactionPin(omk, acceptance);

	if (autonomy !== undefined) {
		registerGoalCostAccounting(omk, autonomy);
		// AU2: an explicit user steer (not an extension message, not a command) revokes the loop.
		omk.on("input", async (event, ctx) => {
			if (event.source !== "extension" && event.streamingBehavior !== "steer") autonomy.freshAudit();
			if (event.streamingBehavior !== "steer" || event.source === "extension") return { action: "continue" };
			if (event.text.trimStart().startsWith("/")) return { action: "continue" };
			try {
				await autonomy.revoke(new DurableGoalStore(goalPath(ctx.cwd)), ctx);
				const paused = await new DurableGoalStore(goalPath(ctx.cwd)).current();
				if (paused?.status === "paused") {
					resumePreflight.beforeLifecycle("pause", paused, ctx, omk, acceptance, autonomy);
				}
			} catch (error) {
				if (!(error instanceof DurableGoalError)) throw error;
			}
			return { action: "continue" };
		});
	}

	// Spec 098: registered only with the flag on, so the off arm adds no handler.
	if (goalOutputRecallEnabled()) {
		omk.on("tool_call", (event, ctx) => {
			flow.recallAccess.observe(event.toolName, event.input, ctx.cwd);
			return undefined;
		});
	}

	// Spec 118 D2 (`delete` only): finish interrupted deletes at startup; hide deleted links on resume (EV9).
	if (evidenceLifecycleDeleteEnabled()) {
		omk.on("session_start", (_event, ctx) => {
			// Recovery must never fail session start. Logged as an error code only (no path, no message text).
			try {
				recoverEvidenceDeletions(outputRecallDir(ctx.cwd));
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				try {
					omk.appendEntry("evidence_recovery_failed", { code: typeof code === "string" ? code : "unknown" });
				} catch {
					// observation only
				}
			}
		});
		omk.on(
			"context",
			(event, ctx) => {
				const messages = rewriteRecallLinksInMessages(event.messages, ctx.cwd);
				return messages === undefined ? undefined : { messages };
			},
			{ mutatesMessages: false },
		);
	}

	function continueGoal(advanced: DurableGoalSnapshot, detail: string): void {
		// AU2: a continuation of a revoked round is dropped, even one from a settle already in flight.
		if (autonomy?.isRevoked(advanced)) {
			autonomy.rejectContinuation(advanced);
			return;
		}
		const seam = continuationSeam(advanced, trustedCheckpointDigests);
		// The run that just settled still owns the session, so queue behind it.
		omk.sendUserMessage(
			`Continue the active goal (${advanced.completedRounds}/${advanced.maxRounds}): ${advanced.objective}${seam}${detail}`,
			{ deliverAs: "followUp" },
		);
	}

	omk.registerCommand("goal", {
		description:
			"Show, set, verify, checkpoint, pause, resume, complete, or clear the durable session goal (/goal verify <command> approves an acceptance check)",
		handler: async (args, ctx) => {
			const store = new DurableGoalStore(goalPath(ctx.cwd));
			const text = args.trim();
			try {
				if (text.length === 0) {
					const current = await store.current();
					if (!current) return ctx.ui.notify("no durable goal", "info");
					const lines = [flow.line(current)];
					if (acceptance.approvedCommand(current) !== undefined && current.status !== "completed") {
						const gap = acceptance.acceptanceGap(current, ctx.cwd);
						lines.push(`evidence: ${gap ?? "a passing receipt matches the current workspace"}`);
					}
					ctx.ui.notify(renderGoal(current, ...lines), "info");
					return;
				}
				autonomy?.restore(ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries());
				const existing = await store.current();
				// Spec 119 (flag on only): `/goal budget`, user-set only.
				if (autonomy?.budgetCommand(text, existing, ctx)) return;
				if (text === "verify" || text.startsWith("verify ")) {
					await flow.verify(text, existing, store, ctx);
					return;
				}
				const lifecycle = parseGoalLifecycleCommand(text);
				if (lifecycle) {
					const { next, preflight } = await executeGoalLifecycleCommand({
						session: resumePreflight,
						kind: lifecycle.kind,
						acknowledged: lifecycle.acknowledged,
						existing,
						store,
						ctx,
						omk,
						acceptance,
						autonomy,
						trustedCheckpointDigests,
						continueGoal,
					});
					ctx.ui.notify(
						preflight ? renderGoal(next, flow.line(next), preflight) : renderGoal(next, flow.line(next)),
						"info",
					);
					return;
				}
				const payload = checkpointPayload(text);
				if (payload !== null) {
					const next = await recordGoalCheckpointCommand(
						store,
						existing,
						payload,
						'usage: /goal checkpoint {"core":[],"verified":[],"open":[],"next":"..."}',
						trustedCheckpointDigests,
						(customType, data) => omk.appendEntry(customType, data),
					);
					ctx.ui.notify(renderGoal(next), "info");
					return;
				}
				const next = await createOrEditGoalCommand(
					store,
					existing,
					text,
					ctx.cwd,
					goalPath(ctx.cwd),
					acceptance,
					autonomy ? (g) => autonomy.forget(g) : undefined,
				);
				ctx.ui.notify(renderGoal(next, flow.line(next)), "info");
			} catch (error) {
				ctx.ui.notify(error instanceof DurableGoalError ? error.message : "goal command failed", "error");
			} finally {
				if (requiredTools.enabled) requiredTools.sync(await store.current().catch(() => null));
			}
		},
	});

	// `agent_settled` is the end no retry follows; `agent_end` also fires for attempts about to be retried.
	omk.on("agent_settled", async (event, ctx) => {
		const store = new DurableGoalStore(goalPath(ctx.cwd));
		let current: DurableGoalSnapshot | null;
		try {
			current = await store.current();
		} catch (error) {
			const code = unavailableWorkspaceCode(error);
			if (!code) throw error;
			omk.appendEntry("goal_workspace_unavailable", { code });
			return;
		}
		if (requiredTools.enabled) requiredTools.sync(current);
		if (!current) return;
		autonomy?.restore(ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries());
		const observed =
			autonomy !== undefined && current.status === "active"
				? autonomy.observe(current, event.messages, Date.now(), event.settlementId)
				: undefined;
		const decision = decideGoalContinuation({
			status: current.status,
			completedRounds: current.completedRounds,
			maxRounds: current.maxRounds,
			hasQueuedMessages: ctx.hasPendingMessages(),
			...(observed !== undefined ? { autonomy: observed } : {}),
		});
		if (decision.reason === "queued") return;
		try {
			if (autonomy !== undefined && current.status === "active") {
				// G8: a stop or revoke without a later explicit resume (incl. an unknown stop reason) fails closed.
				if (!autonomy.mayContinue(current, ctx)) return;
				if (
					decision.reason === "budget-limit" ||
					decision.reason === "deadline" ||
					decision.reason === "outcome-unknown" ||
					decision.reason === "scope-changed"
				) {
					await autonomy.stop(store, current, decision.reason, ctx);
					resumePreflight.beforeLifecycle("pause", current, ctx, omk, acceptance, autonomy);
					return;
				}
			}
			if (current.status === "active" && acceptance.approvedCommand(current) !== undefined) {
				await criticGate.runSettle(decision, ctx, () => flow.settle(store, current, decision, ctx));
				return;
			}
			// Keep the goal active after no progress so the next prompt or /goal resume continues.
			if (decision.reason === "no-progress") {
				ctx.ui.notify(
					"goal auto-continue stopped: 3 rounds in a row made no tool call; send a prompt to continue",
					"info",
				);
				return;
			}
			if (!decision.continue) return;
			const advanced = await store.transition(
				{ kind: "advance-round", ref: current.ref },
				nextDurableGoalTimestamp(current),
			);
			continueGoal(advanced, "");
		} catch (error) {
			// A command can change the goal while the turn settles; report it rather than fail the turn.
			if (!(error instanceof DurableGoalError)) throw error;
			// AU2: a steer paused the goal while this settle ran; its continuation is refused, and counted.
			if (autonomy?.isRevoked(current)) {
				autonomy.rejectContinuation(current);
				return;
			}
			ctx.ui.notify(error.message, "error");
		}
	});

	omk.on("session_shutdown", () => {
		acceptance.abort();
	});
}
