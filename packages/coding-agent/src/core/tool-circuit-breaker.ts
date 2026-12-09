/**
 * Sliding-window per-tool error circuit breaker (`OMK_TOOL_CIRCUIT_BREAKER=1`).
 *
 * Tracks consecutive failures on non-exempt tools regardless of varying arguments,
 * opens with exponential cooldown backoff, and gates recovery with a single half-open probe.
 */

import { normalizeErrorSummary } from "./progress-stall.ts";

export const TOOL_CIRCUIT_BREAKER_ENV = "OMK_TOOL_CIRCUIT_BREAKER";
export const TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV = "OMK_TOOL_CIRCUIT_BREAKER_THRESHOLD";
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 4;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
export const DEFAULT_CIRCUIT_MAX_COOLDOWN_MS = 120_000;
export const DEFAULT_CIRCUIT_COOLDOWN_TURNS = 2;
export const DEFAULT_CIRCUIT_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
	"bash",
	"read",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
]);

export type ToolCircuitState = "closed" | "open" | "half-open";

export interface ToolCircuitBreakerOptions {
	readonly failureThreshold?: number;
	readonly cooldownMs?: number;
	readonly maxCooldownMs?: number;
	readonly cooldownTurns?: number;
	readonly exemptTools?: ReadonlySet<string>;
	readonly now?: () => number;
}

export type ToolCircuitDecision =
	| { readonly allowed: true; readonly state: ToolCircuitState; readonly probe?: true }
	| {
			readonly allowed: false;
			readonly state: "open";
			readonly reason: string;
			readonly retryAfterMs: number;
			readonly consecutiveFailures: number;
			readonly lastError: string;
	  };

export interface ToolCircuitSnapshot {
	readonly toolName: string;
	readonly state: ToolCircuitState;
	readonly consecutiveFailures: number;
	readonly cooldownMs: number;
	readonly lastError: string;
}

interface ToolCircuitRecordBase {
	readonly consecutiveFailures: number;
	readonly cooldownMs: number;
	readonly lastError: string;
}

type ToolCircuitRecord =
	| (ToolCircuitRecordBase & { readonly state: "closed" })
	| (ToolCircuitRecordBase & { readonly state: "open"; readonly openedAtMs: number; readonly openedAtTurn: number })
	| (ToolCircuitRecordBase & {
			readonly state: "half-open";
			readonly openedAtMs: number;
			readonly openedAtTurn: number;
			readonly probeInFlight: boolean;
	  });

export function isToolCircuitBreakerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[TOOL_CIRCUIT_BREAKER_ENV]?.trim() === "1";
}

export function resolveCircuitFailureThreshold(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]?.trim();
	if (!raw || !/^\d+$/.test(raw)) return DEFAULT_CIRCUIT_FAILURE_THRESHOLD;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_CIRCUIT_FAILURE_THRESHOLD;
	return Math.min(20, Math.max(2, parsed));
}

function normalizeLimit(value: number | undefined, fallback: number, min: number): number {
	if (value === undefined || Number.isNaN(value)) return fallback;
	return value === Number.POSITIVE_INFINITY ? value : Math.max(min, Math.trunc(value));
}

function blockedDecision(
	toolName: string,
	record: ToolCircuitRecordBase,
	retryAfterMs: number,
	probeInFlight: boolean,
): ToolCircuitDecision {
	const errSuffix = record.lastError ? ` Last error: ${record.lastError}.` : "";
	const retryText = Number.isFinite(retryAfterMs) ? `${Math.ceil(retryAfterMs / 1000)}s` : "cooldown";
	const reason = probeInFlight
		? `Tool circuit breaker half-open for "${toolName}" with a recovery probe already in flight.${errSuffix} Wait for the probe result before retrying.`
		: `Tool circuit breaker open for "${toolName}" after ${record.consecutiveFailures} consecutive failures (retry in ${retryText} or after cooldown turns).${errSuffix} Try a different tool or approach.`;
	return {
		allowed: false,
		state: "open",
		reason,
		retryAfterMs,
		consecutiveFailures: record.consecutiveFailures,
		lastError: record.lastError,
	};
}

function toSnapshot(toolName: string, record: ToolCircuitRecord): ToolCircuitSnapshot {
	return {
		toolName,
		state: record.state,
		consecutiveFailures: record.consecutiveFailures,
		cooldownMs: record.cooldownMs,
		lastError: record.lastError,
	};
}

export class ToolCircuitBreaker {
	private readonly failureThreshold: number;
	private readonly baseCooldownMs: number;
	private readonly maxCooldownMs: number;
	private readonly cooldownTurns: number;
	private readonly exemptTools: ReadonlySet<string>;
	private readonly now: () => number;
	private readonly records = new Map<string, ToolCircuitRecord>();
	private turnCounter = 0;

	constructor(options: ToolCircuitBreakerOptions = {}) {
		this.failureThreshold = normalizeLimit(options.failureThreshold, DEFAULT_CIRCUIT_FAILURE_THRESHOLD, 1);
		this.baseCooldownMs = normalizeLimit(options.cooldownMs, DEFAULT_CIRCUIT_COOLDOWN_MS, 0);
		this.maxCooldownMs = Math.max(
			this.baseCooldownMs,
			normalizeLimit(options.maxCooldownMs, DEFAULT_CIRCUIT_MAX_COOLDOWN_MS, 0),
		);
		this.cooldownTurns = normalizeLimit(options.cooldownTurns, DEFAULT_CIRCUIT_COOLDOWN_TURNS, 1);
		this.exemptTools = options.exemptTools ?? DEFAULT_CIRCUIT_EXEMPT_TOOLS;
		this.now = options.now ?? Date.now;
	}

	beforeCall(toolName: string): ToolCircuitDecision {
		if (this.exemptTools.has(toolName)) return { allowed: true, state: "closed" };
		const record = this.records.get(toolName);
		if (!record || record.state === "closed") return { allowed: true, state: "closed" };

		const elapsedMs = Math.max(0, this.now() - record.openedAtMs);
		if (record.state === "open") {
			if (elapsedMs >= record.cooldownMs || this.turnCounter - record.openedAtTurn >= this.cooldownTurns) {
				this.records.set(toolName, { ...record, state: "half-open", probeInFlight: true });
				return { allowed: true, state: "half-open", probe: true };
			}
			return blockedDecision(toolName, record, Math.max(0, record.cooldownMs - elapsedMs), false);
		}

		if (record.probeInFlight) {
			return blockedDecision(toolName, record, Math.max(0, record.cooldownMs - elapsedMs), true);
		}
		this.records.set(toolName, { ...record, probeInFlight: true });
		return { allowed: true, state: "half-open", probe: true };
	}

	recordSuccess(toolName: string): void {
		this.records.delete(toolName);
	}

	recordFailure(toolName: string, rawError?: string): ToolCircuitSnapshot | undefined {
		if (this.exemptTools.has(toolName)) return undefined;
		const lastError = normalizeErrorSummary(rawError ?? "");
		const existing = this.records.get(toolName);
		const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
		const shouldOpen =
			existing?.state === "half-open" || existing?.state === "open" || consecutiveFailures >= this.failureThreshold;
		const next: ToolCircuitRecord = shouldOpen
			? {
					state: "open",
					consecutiveFailures,
					cooldownMs:
						existing?.state === "half-open"
							? Math.min(this.maxCooldownMs, existing.cooldownMs * 2)
							: existing?.state === "open"
								? existing.cooldownMs
								: this.baseCooldownMs,
					lastError,
					openedAtMs: this.now(),
					openedAtTurn: this.turnCounter,
				}
			: { state: "closed", consecutiveFailures, cooldownMs: this.baseCooldownMs, lastError };

		this.records.set(toolName, next);
		return toSnapshot(toolName, next);
	}

	onTurnEnd(): void {
		this.turnCounter += 1;
	}

	reset(): void {
		this.records.clear();
		this.turnCounter = 0;
	}

	snapshot(toolName: string): ToolCircuitSnapshot | undefined {
		const record = this.records.get(toolName);
		return record ? toSnapshot(toolName, record) : undefined;
	}
}
