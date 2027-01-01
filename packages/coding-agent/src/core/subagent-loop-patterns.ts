/**
 * Pure pattern detectors, cycle-safe canonicalization, bounded LRU digest memory,
 * and streak helpers for the spec 071 subagent loop guard.
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Message } from "omk-ai";
import type { LoopRecord } from "./identical-loop.ts";

export interface LoopCallRecord extends LoopRecord {
	readonly id: string;
	readonly turn?: number;
	result?: string;
}

export interface ErrorStreakState {
	readonly text: string;
	readonly count: number;
	readonly turn: number;
}

export interface MonologueStreakState {
	readonly digest: string;
	readonly count: number;
	readonly turn: number;
}

/** Extended loop-guard thresholds kept separate from spec 071's locked rule table. */
export const SUBAGENT_LOOP_GUARD_EXTENDED_RULES = {
	cyclePeriods: [3, 4] as readonly number[],
	cycleRepetitions: 3,
	monologueTurns: 3,
} as const;

const MAX_CANONICAL_DEPTH = 16;
const MAX_CANONICAL_NODES = 2_048;

export function loopDigest(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** Cycle-safe, depth- and node-bounded order-independent key for set membership. */
export function canonicalJson(value: unknown): string {
	let visited = 0;
	const seen = new WeakSet<object>();
	const encode = (v: unknown, depth: number): string => {
		if (++visited > MAX_CANONICAL_NODES) return '"__omk_max_nodes__"';
		if (v === undefined) return '"__omk_undefined__"';
		if (v === null) return "null";
		if (typeof v === "bigint") return JSON.stringify(`__omk_bigint__:${v.toString()}`);
		if (typeof v !== "object") return JSON.stringify(v) ?? '"__omk_other__"';
		if (v instanceof Date) return JSON.stringify(`__omk_date__:${v.toISOString()}`);
		if (v instanceof RegExp) return JSON.stringify(`__omk_regexp__:${v.toString()}`);
		if (depth >= MAX_CANONICAL_DEPTH) return '"__omk_max_depth__"';
		if (seen.has(v)) return '"__omk_circular__"';
		seen.add(v);
		try {
			if (Array.isArray(v)) {
				return `[${v.map((item) => encode(item, depth + 1)).join(",")}]`;
			}
			const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			return `{${entries.map(([k, nested]) => `${JSON.stringify(k)}:${encode(nested, depth + 1)}`).join(",")}}`;
		} finally {
			seen.delete(v);
		}
	};
	return encode(value, 0);
}

function sameCall(left: LoopCallRecord, right: LoopCallRecord): boolean {
	return left.toolName === right.toolName && isDeepStrictEqual(left.args, right.args);
}

function sameStep(left: LoopCallRecord, right: LoopCallRecord): boolean {
	return left.result === right.result && sameCall(left, right);
}

/** OpenHands `_is_stuck_repeating_action_observation`: the last N calls and their results are equal. */
export function isIdenticalRun(calls: readonly LoopCallRecord[], need: number): boolean {
	if (calls.length < need) return false;
	const tail = calls.slice(-need);
	if (tail.some((call) => call.result === undefined)) return false;
	return tail.every((call) => sameStep(tail[0]!, call));
}

/** OpenHands `_is_stuck_alternating_action_observation`: a[i] == a[i+2] for calls and results. */
export function isPingPongRun(calls: readonly LoopCallRecord[], need: number): boolean {
	if (calls.length < need) return false;
	const tail = calls.slice(-need);
	if (tail.some((call) => call.result === undefined)) return false;
	if (sameCall(tail[0]!, tail[1]!)) return false;
	for (let index = 0; index + 2 < tail.length; index += 1) {
		if (!sameStep(tail[index]!, tail[index + 2]!)) return false;
	}
	return true;
}

/**
 * Exact structural primitive k-cycle detector (rejects any proper divisor sub-cycle
 * so period-1 identical calls and period-2 ping-pong never double-fire under period 4/6).
 */
export function isCyclicRun(calls: readonly LoopCallRecord[], period: number, repetitions = 3): boolean {
	if (!Number.isInteger(period) || !Number.isInteger(repetitions) || period < 2 || repetitions < 2) return false;
	const need = period * repetitions;
	if (calls.length < need) return false;
	const tail = calls.slice(-need);
	if (tail.some((call) => call.result === undefined)) return false;
	const base = tail.slice(0, period);
	for (let d = 1; d < period; d += 1) {
		if (period % d !== 0) continue;
		let subCycle = true;
		for (let i = 0; i + d < period; i += 1) {
			if (!sameStep(base[i]!, base[i + d]!)) {
				subCycle = false;
				break;
			}
		}
		if (subCycle) return false;
	}
	for (let index = 0; index + period < tail.length; index += 1) {
		if (!sameStep(tail[index]!, tail[index + period]!)) return false;
	}
	return true;
}

export function detectAlternatingOrCyclicLoop(
	calls: readonly LoopCallRecord[],
	pingPongCalls: number,
): { rule: "ping_pong" | "cycle"; message: string; count: number } | undefined {
	if (isPingPongRun(calls, pingPongCalls)) {
		return { rule: "ping_pong", message: `A·B ping-pong over ${pingPongCalls} calls`, count: pingPongCalls };
	}
	const reps = SUBAGENT_LOOP_GUARD_EXTENDED_RULES.cycleRepetitions;
	for (const period of SUBAGENT_LOOP_GUARD_EXTENDED_RULES.cyclePeriods) {
		if (isCyclicRun(calls, period, reps)) {
			return {
				rule: "cycle",
				message: `${period}-step call/result cycle repeated ${reps} times`,
				count: period * reps,
			};
		}
	}
	return undefined;
}

export function advanceErrorStreak(prev: ErrorStreakState | undefined, text: string, turn: number): ErrorStreakState {
	if (prev?.text !== text) return { text, count: 1, turn };
	return prev.turn !== turn ? { text, count: prev.count + 1, turn } : prev;
}

/** Track consecutive near-identical tool-less assistant monologue turns (trims whitespace before punctuation). */
export function advanceMonologueStreak(
	prev: MonologueStreakState | undefined,
	text: string,
	turn: number,
): MonologueStreakState | undefined {
	const normalized = text
		.trim()
		.toLowerCase()
		.replace(/\s+/g, " ")
		.replace(/[.!?,;:]+$/g, "")
		.trim();
	if (!normalized) return undefined;
	const digest = loopDigest(normalized);
	if (prev?.digest !== digest) return { digest, count: 1, turn };
	return prev.turn !== turn ? { digest, count: prev.count + 1, turn } : prev;
}

/** Exact bounded LRU digest set preventing unbounded `seenOutputs` growth across long workers. */
export class LruDigestSet {
	private readonly maxSize: number;
	private readonly entries = new Set<string>();

	constructor(maxSize = 512) {
		this.maxSize = Number.isFinite(maxSize) ? Math.max(1, Math.floor(maxSize)) : 512;
	}

	has(key: string): boolean {
		if (!this.entries.has(key)) return false;
		this.entries.delete(key);
		this.entries.add(key);
		return true;
	}

	add(key: string): void {
		this.entries.delete(key);
		this.entries.add(key);
		while (this.entries.size > this.maxSize) {
			const oldest = this.entries.values().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	get size(): number {
		return this.entries.size;
	}
}

export function pruneStalePending(
	pending: Map<string, LoopCallRecord>,
	currentTurn: number,
	maxAgeTurns: number,
): void {
	for (const [id, rec] of pending) {
		if (rec.turn !== undefined && currentTurn - rec.turn > maxAgeTurns) pending.delete(id);
	}
}

export function extractToolResultText(message: Extract<Message, { role: "toolResult" }>): string {
	return message.content
		.map((part) => (part.type === "text" ? part.text : `[image ${part.mimeType} ${loopDigest(part.data)}]`))
		.join("\n");
}

export function extractAssistantText(message: Extract<Message, { role: "assistant" }>): string {
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function assistantBilledTokens(message: Extract<Message, { role: "assistant" }>): number {
	const u = message.usage;
	return u ? u.input + u.output + u.cacheRead + u.cacheWrite : 0;
}

export function recordToolErrorStreak(
	streaks: Map<string, ErrorStreakState>,
	callKey: string,
	exactSig: string,
	turns: number,
	recencyTurns: number,
	maxKeys: number,
): number {
	const prev = streaks.get(callKey);
	const recentPrev = prev && turns - prev.turn <= recencyTurns ? prev : undefined;
	const next = advanceErrorStreak(recentPrev, exactSig, turns);
	streaks.delete(callKey);
	streaks.set(callKey, next);
	if (streaks.size > maxKeys) streaks.delete(streaks.keys().next().value!);
	return next.count;
}
