import type { FailedAttemptDigest } from "../tool-morphing/index.ts";
import type { CheckRun } from "./check-run.ts";
import {
	computeEditThrashIndex,
	type LoopPolicy,
	normalizeVerifySignature,
	type TurnTelemetry,
} from "./stall-evaluator.ts";

/** A check that is failing now. */
export interface CheckStall {
	readonly command: string;
	readonly signature: string;
	readonly summary: string;
	/** Failures with this signature since the check last passed. */
	readonly failures: number;
	advised: boolean;
	raced: boolean;
}

/** What one turn added. */
export interface StallObservation {
	/** The checks that failed in the turn, most repeated first. */
	readonly failed: readonly CheckStall[];
	readonly editThrashIndex: number;
	readonly parseFailStreak: number;
}

export interface StallAdvice {
	readonly reason: string;
	/** What to tell the model. */
	readonly advisory: string;
	/** The check that is stuck; undefined for repeated edits and rejected edits. */
	readonly command?: string;
	readonly signature: string | null;
}

type StallTurn = Pick<TurnTelemetry, "touchedHunks" | "parseOrToolError">;

const MAX_TRACKED_CHECKS = 8;
const MAX_HUNKS_PER_TURN = 64;
const MAX_SUMMARY_CHARS = 120;

/** What the run is stuck on. Bounded: a few failing checks, the edit window and one streak. */
export class StallEvidence {
	private readonly policy: Required<LoopPolicy>;
	/** Failing checks by command, least recently run first. */
	private readonly checks = new Map<string, CheckStall>();
	private readonly editWindow: Pick<TurnTelemetry, "touchedHunks">[] = [];
	private parseFailStreak = 0;
	private thrashAdvised = false;
	private parseAdvised = false;

	constructor(policy: Required<LoopPolicy>) {
		this.policy = policy;
	}

	observe(turn: StallTurn, runs: readonly CheckRun[]): StallObservation {
		const failed = new Set<string>();
		for (const run of runs) {
			if (this.record(run)) failed.add(run.command);
			else failed.delete(run.command);
		}

		this.editWindow.push({ touchedHunks: turn.touchedHunks.slice(0, MAX_HUNKS_PER_TURN) });
		if (this.editWindow.length > this.policy.editThrashWindow) this.editWindow.shift();
		const editThrashIndex = computeEditThrashIndex(this.editWindow, this.policy.editThrashWindow);
		if (editThrashIndex < this.policy.editThrashThreshold) this.thrashAdvised = false;

		this.parseFailStreak = turn.parseOrToolError ? this.parseFailStreak + 1 : 0;
		if (this.parseFailStreak === 0) this.parseAdvised = false;

		return {
			failed: [...failed]
				.flatMap((command) => this.checks.get(command) ?? [])
				.sort((a, b) => b.failures - a.failures),
			editThrashIndex,
			parseFailStreak: this.parseFailStreak,
		};
	}

	/** The first stall the turn shows that has not been advised yet, now marked as advised. */
	claimAdvice(seen: StallObservation, turn: StallTurn): StallAdvice | undefined {
		const { verifyStallEscalateK, editThrashThreshold, parseFailStreakK } = this.policy;
		const check = seen.failed.find((stall) => !stall.advised && stall.failures >= verifyStallEscalateK);
		if (check) {
			check.advised = true;
			const reason = `verify_stall_count=${check.failures} >= ${verifyStallEscalateK}`;
			const subject = check.command ? `\`${check.command}\`` : "The same check";
			const advisory = `Stall detected: ${subject} has failed ${check.failures} times with the same error. Do not rerun it unchanged: state the cause you assume, make one change that tests it, then run the check again.`;
			return { reason, advisory, command: check.command, signature: check.signature };
		}
		if (!this.thrashAdvised && turn.touchedHunks.length > 0 && seen.editThrashIndex >= editThrashThreshold) {
			this.thrashAdvised = true;
			const reason = `edit_thrash_index=${seen.editThrashIndex} >= ${editThrashThreshold}`;
			const advisory =
				"Stall detected: the same edits keep being attempted. Read the file and the latest failure again and change approach before the next edit.";
			return { reason, advisory, signature: null };
		}
		if (!this.parseAdvised && seen.parseFailStreak >= parseFailStreakK) {
			this.parseAdvised = true;
			const reason = `parse_fail_streak=${seen.parseFailStreak} >= ${parseFailStreakK}`;
			const advisory = `Stall detected: ${seen.parseFailStreak} edits in a row were rejected. Read the target file and copy its current text exactly before editing again.`;
			return { reason, advisory, signature: null };
		}
		return undefined;
	}

	/** A check stuck long enough to race, at most once per stall. */
	claimRace(seen: StallObservation): CheckStall | undefined {
		const check = seen.failed.find((stall) => !stall.raced && stall.failures >= this.policy.verifyStallRaceK);
		if (check) check.raced = true;
		return check;
	}

	failedAttempts(): FailedAttemptDigest[] {
		const bySignature = new Map([...this.checks.values()].map((stall) => [stall.signature, stall.summary]));
		return [...bySignature].map(([hash, summary]) => ({ hash, summary }));
	}

	/** Returns whether the run failed. A pass clears the check. */
	private record(run: CheckRun): boolean {
		const previous = this.checks.get(run.command);
		this.checks.delete(run.command);
		if (run.passed) return false;
		const signature = normalizeVerifySignature(run.output);
		const repeated = previous?.signature === signature ? previous : undefined;
		this.checks.set(run.command, {
			command: run.command,
			signature,
			summary: run.output.split("\n")[0]?.trim().slice(0, MAX_SUMMARY_CHARS) || "verify failed",
			failures: (repeated?.failures ?? 0) + 1,
			advised: repeated?.advised ?? false,
			raced: repeated?.raced ?? false,
		});
		const oldest = this.checks.keys().next().value;
		if (this.checks.size > MAX_TRACKED_CHECKS && oldest !== undefined) this.checks.delete(oldest);
		return true;
	}
}
