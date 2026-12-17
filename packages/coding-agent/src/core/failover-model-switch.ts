/** Provider-error failover: which model to switch to, and when a failover-picked candidate is itself dead. */
import type { Api, AssistantMessage, Model } from "omk-ai";
import { classifyAssistantError } from "./provider-error-classification.ts";
import {
	isTerminalProviderErrorMessage,
	type ProviderResilienceSettings,
	pickFailoverCandidate,
	resolveProviderResilience,
	shouldHonorProviderFailover,
} from "./provider-resilience.ts";
import { failoverModelKey, isFailoverTriggerError } from "./provider-retry.ts";

/**
 * The model failover/rotation picked this turn rejected the request outright (403 entitlement,
 * auth, unsupported model). It can never serve this turn, so the chain advances instead of the
 * turn ending on it. `refused` is non-empty only inside an automatic sequence, so a denial from
 * the user's own model stays non-retryable. A `--model` pin keeps the pre-existing behavior: the
 * turn ends on the denial rather than moving to yet another model.
 */
export function isFailoverCandidateDenial(
	message: AssistantMessage,
	current: { readonly provider: string; readonly id: string } | undefined,
	refused: ReadonlySet<string>,
	modelPinned: boolean,
): boolean {
	if (modelPinned || !current || refused.size === 0) return false;
	if (message.provider !== current.provider || message.model !== current.id) return false;
	if (refused.has(failoverModelKey(current.provider, current.id))) return false;
	if (message.stopReason !== "error") return false;
	if (isTerminalProviderErrorMessage(message.errorMessage)) return true;
	if (message.providerError || message.providerErrorCode) {
		const kind = classifyAssistantError(message).kind;
		return kind === "auth" || kind === "quota_exhausted" || kind === "permanent_request";
	}
	return false;
}

export interface FailoverSwitchHost {
	readonly model: Model<Api> | undefined;
	readonly modelPinned: boolean;
	readonly settings: ProviderResilienceSettings | undefined;
	/** Models that failed this turn; mutated so later retries advance the chain. */
	readonly refused: Set<string>;
	/** Optional per-route cooldown check; cooled-down candidates are deprioritized before fallback. */
	readonly isCoolingDown?: (key: string) => boolean;
	readonly registry: {
		find(provider: string, id: string): Model<Api> | undefined;
		hasConfiguredAuth(model: Model<Api>): boolean;
	};
	/** Session-only switch: a failover target must never become the saved default. */
	switchTo(model: Model<Api>): Promise<void>;
}

/**
 * Content/safety stops (often false positives on Fable and Claude Opus/Sonnet), quota exhaustion,
 * and a denied failover candidate cannot be fixed by a same-model retry: switch to the first
 * authenticated candidate that has not failed this turn. Returns the model switched to.
 */
export async function switchFailoverModel(
	host: FailoverSwitchHost,
	message: AssistantMessage,
): Promise<Model<Api> | undefined> {
	const resilience = resolveProviderResilience(host.settings);
	const current = host.model;
	const candidateDenied = isFailoverCandidateDenial(message, current, host.refused, host.modelPinned);
	const classified = classifyAssistantError(message);
	if (!candidateDenied) {
		const quotaExhausted = classified.kind === "quota_exhausted";
		if (!shouldHonorProviderFailover(quotaExhausted, resilience, host.modelPinned, current)) return undefined;
		if (!quotaExhausted && !isFailoverTriggerError(message.errorMessage)) return undefined;
	}
	// Do not gate on the source being sticky: Opus emits the same refusal false positive.
	// Mark the model that just failed so it is never re-picked this turn.
	if (current) host.refused.add(failoverModelKey(current.provider, current.id));

	const isAuthenticated = (c: { readonly provider: string; readonly id: string }) => {
		if (host.refused.has(failoverModelKey(c.provider, c.id))) return false;
		const next = host.registry.find(c.provider, c.id);
		return next !== undefined && host.registry.hasConfiguredAuth(next);
	};
	const currentRef = current ? { provider: current.provider, id: current.id } : undefined;
	const maxTries = Math.max(1, resilience.failoverCandidates.length);
	for (let attempt = 0; attempt < maxTries; attempt++) {
		const pick =
			(host.isCoolingDown
				? pickFailoverCandidate(
						resilience.failoverCandidates,
						currentRef,
						(c) => !host.isCoolingDown?.(failoverModelKey(c.provider, c.id)) && isAuthenticated(c),
					)
				: undefined) ?? pickFailoverCandidate(resilience.failoverCandidates, currentRef, isAuthenticated);
		const next = pick ? host.registry.find(pick.provider, pick.id) : undefined;
		if (!pick || !next) return undefined;
		try {
			await host.switchTo(next);
			return next;
		} catch {
			// Auth or guard rejected the switch: blacklist and continue to remaining candidates.
			host.refused.add(failoverModelKey(pick.provider, pick.id));
		}
	}
	return undefined;
}
