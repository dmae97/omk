/**
 * Per-route cooldown tracker for provider failover and route rotation.
 *
 * Prevents subsequent turns in a session from immediately re-hitting a
 * rate-limited, quota-exhausted, auth-failed, or recently unavailable route
 * while its cooldown window is active.
 */

import type { AssistantMessage } from "omk-ai";
import { classifyAssistantError, type ProviderErrorClassification } from "./provider-error-classification.ts";
import { failoverModelKey } from "./provider-retry.ts";

export const RATE_LIMIT_MIN_COOLDOWN_MS = 1_000;
export const RATE_LIMIT_DEFAULT_COOLDOWN_MS = 30_000;
export const RATE_LIMIT_MAX_COOLDOWN_MS = 120_000;
export const QUOTA_COOLDOWN_MS = 300_000;
export const AUTH_COOLDOWN_MS = 600_000;
export const TRANSIENT_COOLDOWN_MS = 15_000;
const MAX_TRACKED_ROUTES = 128;

export interface RouteCooldownEntry {
	readonly untilMs: number;
	readonly kind: ProviderErrorClassification["kind"];
}

/** Compute cooldown duration in milliseconds for a classified provider failure, or 0 for no cross-turn cooldown. */
export function computeRouteCooldownMs(
	classification: Pick<ProviderErrorClassification, "kind">,
	retryAfterMs?: number,
): number {
	switch (classification.kind) {
		case "rate_limit": {
			const requested =
				typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
					? retryAfterMs
					: RATE_LIMIT_DEFAULT_COOLDOWN_MS;
			return Math.min(RATE_LIMIT_MAX_COOLDOWN_MS, Math.max(RATE_LIMIT_MIN_COOLDOWN_MS, Math.round(requested)));
		}
		case "quota_exhausted":
			return QUOTA_COOLDOWN_MS;
		case "auth":
			return AUTH_COOLDOWN_MS;
		case "transient_transport":
			return TRANSIENT_COOLDOWN_MS;
		default:
			return 0;
	}
}

export class RouteCooldownTracker {
	private readonly entries = new Map<string, RouteCooldownEntry>();
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	/** Record a classified failure for `routeKey`, extending its cooldown window when applicable. */
	recordFailure(
		routeKey: string,
		classification: Pick<ProviderErrorClassification, "kind">,
		retryAfterMs?: number,
	): number {
		const durationMs = computeRouteCooldownMs(classification, retryAfterMs);
		if (durationMs <= 0) return 0;
		const untilMs = this.now() + durationMs;
		const existing = this.entries.get(routeKey);
		const nextUntil = existing ? Math.max(existing.untilMs, untilMs) : untilMs;
		this.entries.delete(routeKey);
		this.entries.set(routeKey, { untilMs: nextUntil, kind: classification.kind });
		while (this.entries.size > MAX_TRACKED_ROUTES) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
		return Math.max(0, nextUntil - this.now());
	}

	/** Clear any active cooldown for `routeKey` once a turn succeeds on it. */
	recordSuccess(routeKey: string): void {
		this.entries.delete(routeKey);
	}

	/** Remaining cooldown in milliseconds, or 0 if not cooling down. */
	cooldownRemainingMs(routeKey: string): number {
		const entry = this.entries.get(routeKey);
		if (!entry) return 0;
		const remaining = entry.untilMs - this.now();
		if (remaining <= 0) {
			this.entries.delete(routeKey);
			return 0;
		}
		return remaining;
	}

	/** True while `routeKey` is still inside its cooldown window. */
	isCoolingDown(routeKey: string): boolean {
		return this.cooldownRemainingMs(routeKey) > 0;
	}

	/** Record failure metadata from an error assistant message. */
	recordAssistantFailure(message: AssistantMessage): number {
		return this.recordFailure(
			failoverModelKey(message.provider, message.model),
			classifyAssistantError(message),
			message.providerError?.retryAfterMs,
		);
	}

	/** Return a copy of `items` ordered with non-cooling routes first, then shortest cooldown. */
	sortByCooldown<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
		return [...items].sort((a, b) => this.cooldownRemainingMs(keyOf(a)) - this.cooldownRemainingMs(keyOf(b)));
	}
}
