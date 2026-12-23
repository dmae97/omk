import {
	decideExtraTurn,
	FINISH_CHECK_EXTRA_TURN_STOP_MESSAGE,
	FINISH_CHECK_SAVE_NOW_FRACTION,
	FINISH_CHECK_SAVE_NOW_MESSAGE,
	FINISH_CHECK_SKIP_FRACTION,
	FINISH_CHECK_WRAP_UP_MESSAGE,
	finishCheckSkipReason,
	finishDisciplinePrompt,
	isWorkspaceMutatingTool,
	resolveFinishCheckExtraTurn,
	resolveFinishCheckMode,
	resolveFinishCheckReverify,
	reverifySkipReason,
	shouldAddFinishDiscipline,
} from "../../finish-check.ts";
import { hasVerifyReplyLines } from "../../finish-check-lines.ts";
import {
	extractRequirements,
	extraTurnItems,
	type FinishCheckLedgerItem,
	finishCheckToolCap,
	parseFinishCheckLedger,
} from "../../finish-check-requirements.ts";
import { buildReverifyFixMessage, mergeFailingItems, parseVerifyReply } from "../../finish-check-reverify.ts";
import { requestPreCheckSnapshot, resolveSnapshotHandshake } from "../../finish-check-snapshot.ts";
import { excludeRunBudgetWaitMs, readRunBudget, resolveTimeBudgetMs } from "../../remaining-budget.ts";
import type { ExtensionAPI } from "../types.ts";
import { hasVerifierReplyLines, ledgerReply, trackGoalHalted } from "./finish-check-reply.ts";
import {
	createReverifyStage,
	FINISH_CHECK_VERIFY_ENTRY,
	type FinishCheckBudgetReader,
} from "./finish-check-reverify-stage.ts";
import { createFinishCheckRunLogger, type FinishCheckRunLogOptions } from "./finish-check-run-log.ts";
import { createFinishCheckTodo } from "./finish-check-todo.ts";

export interface FinishCheckOptions extends FinishCheckRunLogOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
	/** Budget source for every finish-check threshold and spec 032's trigger; defaults to the shared run clock. */
	readonly readBudget?: FinishCheckBudgetReader;
}

/** Event-bus channel for the verification turn: `{ active: true }` when it starts, `{ active: false, ledger }` when it ends. */
export const FINISH_CHECK_EVENT = "finish_check";
/** Session entry type holding the measured checklist results of a finish check. */
export const FINISH_CHECK_LEDGER_ENTRY = "finish_check_ledger";

/**
 * In headless runs (or with `OMK_FINISH_CHECK=always`), adds finish discipline
 * to the system prompt and one verification turn after a run that changed the
 * workspace. With `OMK_TIME_BUDGET_SEC` it also tells the run to save its
 * outputs at 75%.
 */
export default function finishCheck(omk: ExtensionAPI, options: FinishCheckOptions = {}): void {
	const env = options.env ?? process.env;
	const now = options.now ?? (() => performance.now());
	const mode = resolveFinishCheckMode(env.OMK_FINISH_CHECK);
	if (mode === "off") return;
	const budgetMs = resolveTimeBudgetMs(env.OMK_TIME_BUDGET_SEC);
	// Spec 035's extra turn (and its 90% stop steer) is opt-in; off, the check ends as it did before.
	const extraTurnEnabled = resolveFinishCheckExtraTurn(env.OMK_FINISH_CHECK_EXTRA_TURN);
	const snapshot = resolveSnapshotHandshake(env);
	// Spec 036: the 0.75 / 0.85 / 0.90 checks read the shared run clock, which starts at process
	// start in `runPrintMode`, so finish-check, the bash clamp and spec 033 agree on one origin.
	// Without a bound clock (interactive `OMK_FINISH_CHECK=always`, unit tests) a local clock from
	// extension load is kept, exactly as before.
	let startedAt = now();
	let snapshotSequence = 0;
	const localBudget: FinishCheckBudgetReader = () =>
		budgetMs === undefined
			? undefined
			: { budgetMs, elapsedMs: now() - startedAt, elapsedFraction: (now() - startedAt) / budgetMs };
	// One budget source for the 0.75 / 0.85 / 0.90 checks and spec 032's 0.30 trigger.
	const readBudget = options.readBudget ?? (() => readRunBudget() ?? localBudget());
	const elapsedFraction = (): number | undefined => readBudget()?.elapsedFraction;

	let mutated = false;
	let checked = false;
	let warnedSaveNow = false;
	let checkToolCalls = 0;
	let wrappedUp = false;
	let checkActive = false;
	let extraTurnActive = false;
	let extraTurnsUsed = 0;
	let stoppedExtraTurn = false;
	let requirements: string[] = [];
	// Spec 032: the fresh-context verifier exists only with OMK_FINISH_CHECK_REVERIFY on, so off it adds no handlers.
	const stage = resolveFinishCheckReverify(env.OMK_FINISH_CHECK_REVERIFY)
		? createReverifyStage(omk, readBudget)
		: undefined;
	const runLog = createFinishCheckRunLogger(env, options, { reverify: Boolean(stage), extraTurn: extraTurnEnabled });
	// Spec 032 decision 10: write a held no-check-turn line synchronously, before any other handler awaits.
	// Only with the verifier on, so flag-off runs register exactly main's handlers.
	if (stage) omk.on("session_shutdown", () => runLog.flush());
	// Spec 049: todo checks join the check turn only with OMK_TODO_VERIFY on; off, this is main's message builders.
	const todo = createFinishCheckTodo(omk, env);
	let task = "";
	let firstSettleFraction: number | undefined;
	let checkLedger: FinishCheckLedgerItem[] = [];
	const goalHalted = trackGoalHalted(omk.events);

	omk.on("input", (event) => {
		// Our own follow-up arrives as extension input; only a new user task resets the check.
		if (event.source !== "extension") {
			runLog.flush(); // the previous task ended without a check turn
			mutated = false;
			checked = false;
			checkToolCalls = 0;
			wrappedUp = false;
			extraTurnActive = false;
			extraTurnsUsed = 0;
			stoppedExtraTurn = false;
			requirements = extractRequirements(event.text);
			task = event.text;
			firstSettleFraction = undefined;
			goalHalted.reset();
			stage?.reset();
		}
		return undefined;
	});

	omk.on("before_agent_start", (event, ctx) => {
		if (!shouldAddFinishDiscipline(mode, ctx.hasUI, event.systemPrompt)) return undefined;
		return { systemPrompt: `${event.systemPrompt}\n\n${finishDisciplinePrompt(budgetMs)}` };
	});

	const maybeWarnSaveNow = () => {
		const fraction = elapsedFraction();
		if (!warnedSaveNow && fraction !== undefined && fraction >= FINISH_CHECK_SAVE_NOW_FRACTION) {
			warnedSaveNow = true;
			omk.sendUserMessage(FINISH_CHECK_SAVE_NOW_MESSAGE, { deliverAs: "steer" });
		}
		// The extra turn has no tool cap; at 90% it is told once to keep its best result and stop.
		if (extraTurnActive && !stoppedExtraTurn && fraction !== undefined && fraction >= FINISH_CHECK_SKIP_FRACTION) {
			stoppedExtraTurn = true;
			omk.sendUserMessage(FINISH_CHECK_EXTRA_TURN_STOP_MESSAGE, { deliverAs: "steer" });
		}
	};

	omk.on("tool_execution_end", (event) => {
		if (isWorkspaceMutatingTool(event.toolName)) mutated = true;
		maybeWarnSaveNow();
		// With the extra turn on, only the check turn is capped (the extra turn is ordinary work);
		// off, the cap counts from the check to the next user task, as before spec 035.
		// Once the verifier ran, the cap also stops at the end of the check turn (the verifier has its own).
		if ((extraTurnEnabled || stage?.started ? checkActive : checked) && !wrappedUp) {
			checkToolCalls += 1;
			if (checkToolCalls >= finishCheckToolCap(requirements.length + todo.commandCount)) {
				wrappedUp = true;
				omk.sendUserMessage(FINISH_CHECK_WRAP_UP_MESSAGE, { deliverAs: "steer" });
			}
		}
	});

	// Long reasoning can pass 75% (or 90% in the extra turn) without any tool finishing; check when each assistant message ends too.
	omk.on("message_end", (event) => {
		if (event.message.role === "assistant") maybeWarnSaveNow();
	});

	omk.on("agent_settled", async (event, ctx) => {
		const last = event.messages.at(-1);
		const aborted = last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error");
		if (stage?.active) {
			const reply = ledgerReply(event.messages, hasVerifierReplyLines);
			const outcome = await stage.finish(event.messages, reply, ctx.signal);
			// The fix turn is spec 035's single extra turn, so only OMK_FINISH_CHECK_EXTRA_TURN creates it (spec 032
			// decision 9); without it the verifier only verifies and records.
			const failing = mergeFailingItems(checkLedger, outcome.ledger);
			const fraction = elapsedFraction();
			const fixTurn =
				extraTurnEnabled &&
				decideExtraTurn({
					extraTurnsUsed,
					failing: outcome.failing.length + failing.length,
					unmeasured: 0,
					aborted: aborted || ctx.signal?.aborted === true,
					hasPendingMessages: ctx.hasPendingMessages(),
					elapsedFraction: fraction,
				}) !== undefined;
			const { verdict, findings, mutated: verifierMutated } = outcome;
			omk.events.emit(FINISH_CHECK_EVENT, {
				active: false,
				stage: "verify",
				verdict,
				findings,
				mutated: verifierMutated,
				fixTurn,
			});
			runLog.verifyResult(outcome, failing.length, fixTurn, fraction);
			if (!fixTurn) return;
			extraTurnsUsed += 1;
			extraTurnActive = true;
			omk.sendUserMessage(buildReverifyFixMessage(outcome.failing, failing), { deliverAs: "followUp" });
			return;
		}
		if (extraTurnActive) {
			// The extra turn's REQ lines are recorded; nothing follows it, whatever they say.
			extraTurnActive = false;
			const ledger = parseFinishCheckLedger(ledgerReply(event.messages), requirements);
			omk.appendEntry(FINISH_CHECK_LEDGER_ENTRY, { items: ledger, round: 2 });
			omk.events.emit(FINISH_CHECK_EVENT, { active: false, ledger, round: 2 });
			const verify = stage?.started ? parseVerifyReply(ledgerReply(event.messages, hasVerifyReplyLines)) : undefined;
			if (verify && verify.findings.length > 0) {
				omk.appendEntry(FINISH_CHECK_VERIFY_ENTRY, {
					verdict: verify.verdict,
					findings: verify.findings,
					round: 2,
				});
			}
			return;
		}
		if (checkActive) {
			checkActive = false;
			const ledger =
				requirements.length > 0 ? parseFinishCheckLedger(ledgerReply(event.messages), requirements) : [];
			if (ledger.length > 0) omk.appendEntry(FINISH_CHECK_LEDGER_ENTRY, { items: ledger });
			const { failing, unmeasured } = extraTurnItems(ledger);
			const todoFailing = todo.finish(event.messages, ctx.cwd);
			const skip =
				stage &&
				reverifySkipReason({
					enabled: true,
					hasUI: ctx.hasUI,
					firstSettleFraction,
					aborted,
					hasPendingMessages: ctx.hasPendingMessages(),
					alreadyVerified: stage.started,
				});
			runLog.trigger(skip, firstSettleFraction);
			if (stage && skip === undefined) {
				checkLedger = ledger;
				omk.events.emit(FINISH_CHECK_EVENT, { active: false, ledger });
				if (await stage.start({ task, requirements, unmeasured, cwd: ctx.cwd, signal: ctx.signal }))
					omk.events.emit(FINISH_CHECK_EVENT, { active: true, stage: "verify" });
				return;
			}
			const fraction = elapsedFraction();
			const extraTurn =
				extraTurnEnabled &&
				decideExtraTurn({
					extraTurnsUsed,
					failing: failing.length + todoFailing,
					unmeasured: unmeasured.length,
					aborted,
					hasPendingMessages: ctx.hasPendingMessages(),
					elapsedFraction: fraction,
				});
			runLog.extraTurn(failing.length, unmeasured.length, Boolean(extraTurn), fraction);
			if (!extraTurn) {
				omk.events.emit(FINISH_CHECK_EVENT, { active: false, ledger });
				return;
			}
			extraTurnsUsed += 1;
			extraTurnActive = true;
			const extraTurnIds = [...failing, ...unmeasured].map((item) => item.id);
			omk.events.emit(FINISH_CHECK_EVENT, { active: false, ledger, extraTurn, extraTurnIds });
			omk.sendUserMessage(todo.continueMessage(ledger), { deliverAs: "followUp" });
			return;
		}
		const skip = finishCheckSkipReason({
			mode,
			hasUI: ctx.hasUI,
			alreadyChecked: checked,
			mutatedWorkspace: mutated,
			hasPendingMessages: ctx.hasPendingMessages(),
			aborted,
			goalHalted: goalHalted.value,
			elapsedFraction: elapsedFraction(),
		});
		if (skip !== undefined) {
			// Spec 032 decision 10: held until the task ends, unless a later check turn decides the trigger.
			if (!checked) runLog.holdNoCheckTurn(skip, elapsedFraction());
			return;
		}
		checked = true;
		// Spec 032 decides on the fraction at the first settle, before any snapshot wait.
		firstSettleFraction = elapsedFraction();
		if (snapshot) {
			snapshotSequence += 1;
			const result = await requestPreCheckSnapshot(snapshot, snapshotSequence, { now, sleep: options.sleep });
			// Time spent waiting for a harness snapshot is not part of the run's budget.
			if (readRunBudget()) excludeRunBudgetWaitMs(result.waitedMs);
			else startedAt += result.waitedMs;
		}
		checkActive = true;
		omk.events.emit(FINISH_CHECK_EVENT, { active: true, requirements: [...requirements] });
		omk.sendUserMessage(todo.message(requirements), { deliverAs: "followUp" });
	});
}
