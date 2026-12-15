/**
 * Independent Critic Gate for `/goal` settled completions (`OMK_GOAL_CRITIC=1` or `OMK_HARNESS_V32=1`).
 *
 * When disabled (default G0), `runSettle` delegates directly to `settle()` with zero handlers,
 * zero wrapper overhead, and zero session entries. When enabled, intercepts `acceptance.complete`
 * during settled-turn verification so a fresh-context critic audits the diff and receipt before
 * completion (up to 2 rounds, fail-closed on fail/incomplete/missing-model).
 */

import { DurableGoalError, type DurableGoalSnapshot, nextDurableGoalTimestamp } from "../durable-goal.ts";
import type { DurableGoalStore } from "../durable-goal-store.ts";
import { GOAL_SETTLED_OUTCOME_EVENT } from "../extensions/builtin/goal-controller-text.ts";
import type { ExtensionAPI, ExtensionContext } from "../extensions/types.ts";
import type { GoalAcceptance } from "../goal-acceptance.ts";
import type { GoalContinuationDecision } from "../goal-continuation.ts";
import { goalKeyOf } from "../goal-verification.ts";
import {
	type CompleteCriticFn,
	type CriticVerdictFinding,
	captureBoundedGitDiff,
	criticVerdictAllowsCompletion,
	DEFAULT_CRITIC_MAX_ROUNDS,
	type IndependentCriticVerdict,
	isGoalCriticEnabled,
	runIndependentCritic,
} from "./independent-critic.ts";

export type { CompleteCriticFn };

type ContinueGoal = (advanced: DurableGoalSnapshot, detail: string) => void;

interface CriticRoundState {
	readonly round: number;
	readonly findings: readonly CriticVerdictFinding[];
}

export interface GoalCriticGate {
	runSettle(decision: GoalContinuationDecision, ctx: ExtensionContext, settle: () => Promise<void>): Promise<void>;
}

function criticScopeKey(goal: DurableGoalSnapshot): string {
	return `${goalKeyOf(goal)}\0${goal.objective}`;
}

function summarizeReceipt(goal: DurableGoalSnapshot): string {
	const latest = goal.evidence?.at(-1);
	if (!latest) return "passing deterministic verification check (no persisted receipt metadata)";
	return `receipt=${latest.id.slice(0, 8)} digest=${latest.digest.slice(0, 12)} verifiedBy=${latest.verifiedBy} capturedAt=${latest.capturedAt}`;
}

function formatFindings(findings: readonly CriticVerdictFinding[]): string {
	if (findings.length === 0) return "";
	return findings
		.map((f) => `- [${f.severity}]${f.file ? ` (${f.file})` : ""} ${f.summary}: ${f.evidence}`)
		.join("\n");
}

function formatRepairDetail(verdict: IndependentCriticVerdict): string {
	const lines = [
		`\n\nIndependent critic rejected completion (round ${verdict.round}/${DEFAULT_CRITIC_MAX_ROUNDS}, status=${verdict.status}): ${verdict.summary}`,
	];
	const findingText = formatFindings(verdict.findings);
	if (findingText) lines.push(`Findings to resolve:\n${findingText}`);
	if (verdict.incompleteReason) lines.push(`Incomplete reason: ${verdict.incompleteReason}`);
	lines.push("Address the findings and satisfy the approved verification check.");
	return lines.join("\n");
}

function formatRejectionError(verdict: IndependentCriticVerdict, terminal: boolean): string {
	const prefix = terminal ? "independent critic blocked goal completion" : "independent critic requested repair";
	const detail = verdict.incompleteReason ? `${verdict.summary} (${verdict.incompleteReason})` : verdict.summary;
	return `${prefix} (round ${verdict.round}/${DEFAULT_CRITIC_MAX_ROUNDS}): ${detail}`;
}

async function resolveCriticAuth(
	ctx: ExtensionContext,
	completeCritic: CompleteCriticFn | undefined,
): Promise<{ readonly apiKey?: string } | { readonly error: string }> {
	if (!ctx.model) return { error: "independent critic blocked completion: no active model available" };
	if (completeCritic !== undefined || !ctx.modelRegistry) return {};
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok) return { error: `independent critic blocked completion: ${auth.error}` };
	return { apiKey: auth.apiKey };
}

export function createGoalCriticGate(
	omk: Pick<ExtensionAPI, "appendEntry"> & Partial<Pick<ExtensionAPI, "events">>,
	acceptance: GoalAcceptance,
	continueGoal: ContinueGoal,
	completeCritic?: CompleteCriticFn,
): GoalCriticGate {
	const roundsByGeneration = new Map<string, CriticRoundState>();

	return {
		async runSettle(
			decision: GoalContinuationDecision,
			ctx: ExtensionContext,
			settle: () => Promise<void>,
		): Promise<void> {
			if (!isGoalCriticEnabled()) return settle();

			const baseComplete = acceptance.complete.bind(acceptance);
			const scopedComplete: GoalAcceptance["complete"] = async (
				store: DurableGoalStore,
				goal: DurableGoalSnapshot,
				cwd: string,
			): Promise<DurableGoalSnapshot> => {
				if (acceptance.acceptanceGap(goal, cwd) !== undefined) {
					return baseComplete(store, goal, cwd);
				}

				const auth = await resolveCriticAuth(ctx, completeCritic);
				if ("error" in auth) {
					throw new DurableGoalError("evidence-required", auth.error);
				}
				const model = ctx.model;
				if (!model) {
					throw new DurableGoalError(
						"evidence-required",
						"independent critic blocked completion: no active model",
					);
				}

				const key = criticScopeKey(goal);
				const prior = roundsByGeneration.get(key);
				const round = Math.min(DEFAULT_CRITIC_MAX_ROUNDS, (prior?.round ?? 0) + 1);
				const verdict = await runIndependentCritic(
					{
						objective: goal.objective,
						gitDiff: captureBoundedGitDiff(cwd),
						verifyCommand: acceptance.approvedCommand(goal) ?? "",
						verifyReceiptSummary: summarizeReceipt(goal),
						round,
						maxRounds: DEFAULT_CRITIC_MAX_ROUNDS,
						priorFindings: prior?.findings,
					},
					{
						model,
						apiKey: auth.apiKey,
						signal: ctx.signal,
						complete: completeCritic,
					},
				);

				omk.appendEntry("goal_critic_verdict", {
					goalId: goal.ref.id,
					round: verdict.round,
					status: verdict.status,
					summary: verdict.summary,
					findings: verdict.findings,
					...(verdict.incompleteReason !== undefined ? { incompleteReason: verdict.incompleteReason } : {}),
				});

				if (criticVerdictAllowsCompletion(verdict, true)) {
					roundsByGeneration.delete(key);
					return baseComplete(store, goal, cwd);
				}

				roundsByGeneration.set(key, { round, findings: verdict.findings });
				const canRepair = round < DEFAULT_CRITIC_MAX_ROUNDS && decision.continue && !ctx.hasPendingMessages();
				if (canRepair) {
					const advanced = await store.transition(
						{ kind: "advance-round", ref: goal.ref },
						nextDurableGoalTimestamp(goal),
					);
					continueGoal(advanced, formatRepairDetail(verdict));
					throw new DurableGoalError("evidence-required", formatRejectionError(verdict, false));
				}

				const terminalReason = formatRejectionError(verdict, true);
				const latest = await store.current();
				if (latest?.status === "active") {
					await store.transition(
						{ kind: "block", ref: latest.ref, reason: terminalReason },
						nextDurableGoalTimestamp(latest),
					);
					omk.events?.emit(GOAL_SETTLED_OUTCOME_EVENT, { outcome: "blocked" });
				}
				roundsByGeneration.delete(key);
				throw new DurableGoalError("evidence-required", terminalReason);
			};

			const ownOverride = acceptance as { complete: GoalAcceptance["complete"] };
			const hadOwnComplete = Object.hasOwn(acceptance, "complete");
			const previousOwnComplete = ownOverride.complete;
			ownOverride.complete = scopedComplete;
			try {
				return await settle();
			} finally {
				// Restore prior own property or prototype method cleanly so no override lingers.
				if (hadOwnComplete) ownOverride.complete = previousOwnComplete;
				else delete (acceptance as { complete?: GoalAcceptance["complete"] }).complete;
			}
		},
	};
}
