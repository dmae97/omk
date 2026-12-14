import type { GoalAcceptanceResult } from "../goal-verification.ts";
import { isGoalTwoStageVerifyEnabled, planTwoStageVerification } from "./autoconfig-two-stage.ts";

export interface TwoStageRunOptions {
	readonly cwd: string;
	readonly command: string;
	readonly stop: AbortSignal;
	readonly onOutput?: (data: Buffer) => void;
	readonly runCommand: (
		command: string,
		signal: AbortSignal,
		onOutput?: (data: Buffer) => void,
	) => Promise<GoalAcceptanceResult>;
	readonly stage1TimeoutMs?: number;
	readonly env?: NodeJS.ProcessEnv;
}

function createTimedChildSignal(
	parent: AbortSignal,
	timeoutMs: number,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
	const controller = new AbortController();
	let timedOut = false;
	const onParentAbort = () => controller.abort(parent.reason);
	if (parent.aborted) {
		controller.abort(parent.reason);
		return { signal: controller.signal, didTimeout: () => false, cleanup: () => {} };
	}
	parent.addEventListener("abort", onParentAbort, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`stage-1 verification timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	timer.unref?.();
	return {
		signal: controller.signal,
		didTimeout: () => timedOut,
		cleanup: () => {
			clearTimeout(timer);
			parent.removeEventListener("abort", onParentAbort);
		},
	};
}

/**
 * Execute Stage-1 fast partial-graph check (<=15s) before Stage-2 full verification when
 * `OMK_GOAL_VERIFY_TWO_STAGE=1` (or `OMK_PARETO_HARNESS=1`). Fails fast on Stage-1 errors
 * (preserving `status: "timeout"` instead of `"aborted"` on Stage-1 budget expiration);
 * falls back cleanly to Stage-2 full suite on pass so receipts always prove the full contract.
 */
export async function runGoalTwoStageCheck(options: TwoStageRunOptions): Promise<GoalAcceptanceResult> {
	const { cwd, command, stop, onOutput, runCommand, env = process.env } = options;
	if (!isGoalTwoStageVerifyEnabled(env)) {
		return runCommand(command, stop, onOutput);
	}
	const plan = planTwoStageVerification({
		cwd,
		stage2Command: command,
		isFinishAttempt: false,
		stage1TimeoutMs: options.stage1TimeoutMs,
	});
	if (plan.stage !== "stage1-subset" || plan.command === command) {
		return runCommand(command, stop, onOutput);
	}
	const timed = createTimedChildSignal(stop, plan.timeoutMs);
	let stage1: GoalAcceptanceResult;
	try {
		stage1 = await runCommand(plan.command, timed.signal, onOutput);
	} finally {
		timed.cleanup();
	}
	if (!stage1.passed) {
		if (timed.didTimeout() && !stop.aborted) {
			return {
				...stage1,
				status: "timeout",
				gateReason: `stage-1 verification timed out after ${plan.timeoutMs}ms`,
			};
		}
		return stage1;
	}
	return runCommand(command, stop, onOutput);
}
