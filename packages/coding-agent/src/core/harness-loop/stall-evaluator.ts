import { createHash } from "node:crypto";
import type { ModelMorphFamily } from "omk-protocol";
import { HARNESS_PARETO_DEFAULTS } from "./defaults.ts";

export interface TurnTelemetry {
	readonly turnId: number;
	readonly providerFamily: ModelMorphFamily;
	readonly touchedHunks: readonly string[];
	readonly verifyExitCode: number | null;
	readonly normalizedStderrTopFrames: string;
	readonly parseOrToolError: boolean;
}

export interface DiffAuditMetrics {
	readonly netTestAssertionsDelta: number;
	readonly addedSkipMarkers: number;
	readonly addedEmptyCatchBlocks: number;
	readonly addedProcessExitZero: number;
}

export type LoopAction = "CONTINUE" | "REJECT_REWARD_HACK" | "ESCALATE_HANDOFF" | "SPAWN_WORKTREE_RACE";

export interface LoopPolicy {
	readonly editThrashWindow?: number;
	readonly editThrashThreshold?: number;
	readonly verifyStallEscalateK?: number;
	readonly verifyStallRaceK?: number;
	readonly parseFailStreakK?: number;
}

/** The policy with every unset threshold taken from the canonical defaults. */
export function resolveLoopPolicy(policy: LoopPolicy = {}): Required<LoopPolicy> {
	return {
		editThrashWindow: policy.editThrashWindow ?? HARNESS_PARETO_DEFAULTS.EDIT_THRASH_WINDOW_TURNS,
		editThrashThreshold: policy.editThrashThreshold ?? HARNESS_PARETO_DEFAULTS.EDIT_THRASH_THRESHOLD,
		verifyStallEscalateK: policy.verifyStallEscalateK ?? HARNESS_PARETO_DEFAULTS.VERIFY_STALL_ESCALATE_K,
		verifyStallRaceK: policy.verifyStallRaceK ?? HARNESS_PARETO_DEFAULTS.VERIFY_STALL_RACE_K,
		parseFailStreakK: policy.parseFailStreakK ?? HARNESS_PARETO_DEFAULTS.PATCH_PARSE_FAIL_STREAK_K,
	};
}

export interface StallDiagnostics {
	readonly action: LoopAction;
	readonly stallCount: number;
	readonly verifySignature: string | null;
	readonly editThrashIndex: number;
	readonly parseFailStreak: number;
	readonly reason: string;
}

const HEX_ADDR_RE = /\b0x[0-9a-f]+\b/gi;
const TIMESTAMP_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g;
/** Test runners print run times on the very lines that report the failure. */
const DURATION_RE = /\b\d+(\.\d+)?\s?m?s\b/g;
const ERROR_LINE_RE = /(error|fail|assert|panic|exception|at\s+)/i;

/** Normalize volatile stderr details and hash the top diagnostic stack frames. */
export function normalizeVerifySignature(stderr: string): string {
	const cleaned = stderr.replace(HEX_ADDR_RE, "ADDR").replace(TIMESTAMP_RE, "TS").replace(DURATION_RE, "DUR");
	const lines = cleaned
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const matched = lines.filter((line) => ERROR_LINE_RE.test(line));
	const frames = (matched.length > 0 ? matched : lines).slice(0, 5).join("\n");
	return createHash("sha256").update(frames).digest("hex").slice(0, 16);
}

/** Duplicate hunk modification ratio over the last `windowTurns` turns (`>= 0.50` indicates thrash). */
export function computeEditThrashIndex(
	history: readonly Pick<TurnTelemetry, "touchedHunks">[],
	windowTurns: number = HARNESS_PARETO_DEFAULTS.EDIT_THRASH_WINDOW_TURNS,
): number {
	const recent = history.slice(-Math.max(1, Math.trunc(windowTurns)));
	const allHunks = recent.flatMap((t) => t.touchedHunks);
	if (allHunks.length < 4) return 0;
	const uniqueHunks = new Set(allHunks);
	return Number((1 - uniqueHunks.size / allHunks.length).toFixed(4));
}

/**
 * Count consecutive trailing failing verification turns that share the exact normalized stack signature.
 * Stops immediately upon encountering a passing verification (`verifyExitCode === 0`).
 */
export function computeVerifyStallCount(history: readonly TurnTelemetry[]): {
	readonly stallCount: number;
	readonly latestSignature: string | null;
} {
	let latestSignature: string | null = null;
	let stallCount = 0;

	for (let i = history.length - 1; i >= 0; i -= 1) {
		const turn = history[i];
		if (turn.verifyExitCode === null) continue;
		if (turn.verifyExitCode === 0) break;
		const sig = normalizeVerifySignature(turn.normalizedStderrTopFrames);
		if (latestSignature === null) {
			latestSignature = sig;
			stallCount = 1;
		} else if (sig === latestSignature) {
			stallCount += 1;
		} else {
			break;
		}
	}

	return { stallCount, latestSignature };
}

/** Count trailing consecutive turns with tool-format or patch-parse failures. */
export function computeParseFailureStreak(history: readonly TurnTelemetry[]): number {
	let streak = 0;
	for (let i = history.length - 1; i >= 0; i -= 1) {
		if (history[i].parseOrToolError) streak += 1;
		else break;
	}
	return streak;
}

export function isDiffAuditTampered(audit: DiffAuditMetrics | undefined): boolean {
	if (!audit) return false;
	return (
		audit.netTestAssertionsDelta < 0 ||
		audit.addedSkipMarkers > 0 ||
		audit.addedEmptyCatchBlocks > 0 ||
		audit.addedProcessExitZero > 0
	);
}

/** Detailed deterministic Stall-Entropy diagnostics over turn telemetry and optional diff audit. */
export function evaluateLoopDiagnostics(
	history: readonly TurnTelemetry[],
	audit?: DiffAuditMetrics,
	policy: LoopPolicy = {},
): StallDiagnostics {
	const last = history.at(-1);
	if (!last) {
		return {
			action: "CONTINUE",
			stallCount: 0,
			verifySignature: null,
			editThrashIndex: 0,
			parseFailStreak: 0,
			reason: "empty_history",
		};
	}

	const {
		editThrashWindow,
		editThrashThreshold,
		verifyStallEscalateK: stallEscalateK,
		verifyStallRaceK: stallRaceK,
		parseFailStreakK: parseFailK,
	} = resolveLoopPolicy(policy);

	const { stallCount, latestSignature } = computeVerifyStallCount(history);
	const editThrashIndex = computeEditThrashIndex(history, editThrashWindow);
	const parseFailStreak = computeParseFailureStreak(history);

	if (last.verifyExitCode === 0 && isDiffAuditTampered(audit)) {
		return {
			action: "REJECT_REWARD_HACK",
			stallCount,
			verifySignature: latestSignature,
			editThrashIndex,
			parseFailStreak,
			reason: "anti_reward_hacking_gate_triggered",
		};
	}

	if (stallCount >= stallRaceK) {
		return {
			action: "SPAWN_WORKTREE_RACE",
			stallCount,
			verifySignature: latestSignature,
			editThrashIndex,
			parseFailStreak,
			reason: `verify_stall_count=${stallCount} >= ${stallRaceK}`,
		};
	}

	if (stallCount >= stallEscalateK) {
		return {
			action: "ESCALATE_HANDOFF",
			stallCount,
			verifySignature: latestSignature,
			editThrashIndex,
			parseFailStreak,
			reason: `verify_stall_count=${stallCount} >= ${stallEscalateK}`,
		};
	}

	if (editThrashIndex >= editThrashThreshold) {
		return {
			action: "ESCALATE_HANDOFF",
			stallCount,
			verifySignature: latestSignature,
			editThrashIndex,
			parseFailStreak,
			reason: `edit_thrash_index=${editThrashIndex} >= ${editThrashThreshold}`,
		};
	}

	if (parseFailStreak >= parseFailK) {
		return {
			action: "ESCALATE_HANDOFF",
			stallCount,
			verifySignature: latestSignature,
			editThrashIndex,
			parseFailStreak,
			reason: `parse_fail_streak=${parseFailStreak} >= ${parseFailK}`,
		};
	}

	return {
		action: "CONTINUE",
		stallCount,
		verifySignature: latestSignature,
		editThrashIndex,
		parseFailStreak,
		reason: "progressing",
	};
}

/** Deterministic loop action selector matching the Stall-Entropy contract. */
export function evaluateLoopAction(history: readonly TurnTelemetry[], audit?: DiffAuditMetrics): LoopAction {
	return evaluateLoopDiagnostics(history, audit).action;
}
