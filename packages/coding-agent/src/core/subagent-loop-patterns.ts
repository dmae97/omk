/**
 * Pure pattern detectors and error-streak helpers for the spec 071 subagent loop guard.
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LoopRecord } from "./identical-loop.ts";

export interface LoopCallRecord extends LoopRecord {
	readonly id: string;
	result?: string;
}

export interface ErrorStreakState {
	readonly text: string;
	readonly count: number;
	readonly turn: number;
}

export function loopDigest(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** Order-independent key for set membership (`isDeepStrictEqual` cannot index a Set). */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`).join(",")}}`;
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
	return tail.every((call) => sameStep(tail[0], call));
}

/** OpenHands `_is_stuck_alternating_action_observation`: a[i] == a[i+2] for calls and results. */
export function isPingPongRun(calls: readonly LoopCallRecord[], need: number): boolean {
	if (calls.length < need) return false;
	const tail = calls.slice(-need);
	if (tail.some((call) => call.result === undefined)) return false;
	if (sameCall(tail[0], tail[1])) return false;
	for (let index = 0; index + 2 < tail.length; index += 1) {
		if (!sameStep(tail[index], tail[index + 2])) return false;
	}
	return true;
}

export function advanceErrorStreak(prev: ErrorStreakState | undefined, text: string, turn: number): ErrorStreakState {
	if (prev?.text !== text) return { text, count: 1, turn };
	return prev.turn !== turn ? { text, count: prev.count + 1, turn } : prev;
}
