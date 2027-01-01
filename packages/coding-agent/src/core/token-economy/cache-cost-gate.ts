/**
 * Cache-aware cost gate based on "Context Has a Price: Adding and Removing
 * Context for LLM Coding Agents under Prefix Caching" (Yang et al., arXiv:2611.22238).
 *
 * Exact net savings over horizon H for mutating suffix [k..N-1]:
 *   Net(k) = H * c * sum_{j>=k}(t_before[j] - t_after[j]) - (w - c) * sum_{j>=k}(t_after[j])
 * With WeakMap message-token caching, `cacheExpired` free-compaction window, and
 * an O(N) right-to-left optimal suffix-cut selector.
 */
import type { AgentMessage } from "omk-agent-core";
import {
	DEFAULT_EXPECTED_REMAINING_TURNS,
	DEFAULT_PRESSURE_OVERRIDE_PERCENT,
	estimateMessageSliceTokens,
	estimateSingleMessageTokens,
	findEarliestChangedMessageIndex,
	resolveCacheDiscountRatio,
} from "./cache-pricing.ts";
import type { CacheCostGateDecision, TokenEconomyModelRef } from "./types.ts";

export {
	DEFAULT_EXPECTED_REMAINING_TURNS,
	DEFAULT_PRESSURE_OVERRIDE_PERCENT,
	estimateMessageSliceTokens,
	estimateSingleMessageTokens,
	findEarliestChangedMessageIndex,
	resolveCacheDiscountRatio,
};

export interface CacheCostGateInput {
	readonly originalMessages: readonly AgentMessage[];
	readonly projectedMessages: readonly AgentMessage[];
	readonly model?: TokenEconomyModelRef;
	readonly pressurePercent?: number;
	readonly expectedRemainingTurns?: number;
	readonly pressureOverridePercent?: number;
	readonly cacheExpired?: boolean;
}

function resolveGateParams(input: CacheCostGateInput) {
	const remainingTurns =
		typeof input.expectedRemainingTurns === "number" &&
		Number.isFinite(input.expectedRemainingTurns) &&
		input.expectedRemainingTurns > 0
			? input.expectedRemainingTurns
			: DEFAULT_EXPECTED_REMAINING_TURNS;
	const pressureOverride =
		typeof input.pressureOverridePercent === "number" && Number.isFinite(input.pressureOverridePercent)
			? input.pressureOverridePercent
			: DEFAULT_PRESSURE_OVERRIDE_PERCENT;
	return { remainingTurns, pressureOverride, cacheExpired: Boolean(input.cacheExpired) };
}

/** Exact miss penalty and expected future savings for mutating suffix starting at `cut`. */
function evaluateSuffixCut(
	tokensSaved: number,
	suffixRecomputeTokens: number,
	c: number,
	w: number,
	remainingTurns: number,
	cacheExpired: boolean,
): { readonly missPenalty: number; readonly expectedFutureSavings: number; readonly net: number } {
	const penaltyFactor = cacheExpired ? 0 : Math.max(0, w - c);
	const missPenalty = Number((penaltyFactor * suffixRecomputeTokens).toFixed(2));
	const expectedFutureSavings = Number((c * tokensSaved * remainingTurns).toFixed(2));
	return { missPenalty, expectedFutureSavings, net: expectedFutureSavings - missPenalty };
}

/** Evaluate whether applying `projectedMessages` pays off under prefix caching economics. */
export function evaluateCacheCostGate(input: CacheCostGateInput): CacheCostGateDecision {
	const pricing = resolveCacheDiscountRatio(input.model);
	const earliestChangedIndex = findEarliestChangedMessageIndex(input.originalMessages, input.projectedMessages);
	if (earliestChangedIndex < 0) {
		return {
			allow: true,
			reason: "no_change",
			earliestChangedIndex: -1,
			tokensSaved: 0,
			suffixRecomputeTokens: 0,
			missPenalty: 0,
			expectedFutureSavings: 0,
			pricing,
		};
	}
	const beforeSuffix = estimateMessageSliceTokens(input.originalMessages, earliestChangedIndex);
	const afterSuffix = estimateMessageSliceTokens(input.projectedMessages, earliestChangedIndex);
	const tokensSaved = Math.max(0, beforeSuffix - afterSuffix);
	const suffixRecomputeTokens = afterSuffix;
	const c = pricing.cacheReadRatio;
	const w = pricing.cacheWriteRatio;
	const { remainingTurns, pressureOverride, cacheExpired } = resolveGateParams(input);
	const { missPenalty, expectedFutureSavings, net } = evaluateSuffixCut(
		tokensSaved,
		suffixRecomputeTokens,
		c,
		w,
		remainingTurns,
		cacheExpired,
	);
	const base = {
		earliestChangedIndex,
		tokensSaved,
		suffixRecomputeTokens,
		missPenalty,
		expectedFutureSavings,
		pricing,
	};

	if (typeof input.pressurePercent === "number" && input.pressurePercent >= pressureOverride && tokensSaved > 0) {
		return { allow: true, reason: "pressure_override", ...base };
	}
	if (tokensSaved <= 0) return { allow: false, reason: "cache_miss_exceeds_savings", ...base };
	if (cacheExpired || c >= 0.85) return { allow: true, reason: "uncached_provider", ...base };
	return { allow: net > 0, reason: net > 0 ? "break_even_positive" : "cache_miss_exceeds_savings", ...base };
}

export interface OptimalCutResult {
	readonly decision: CacheCostGateDecision;
	readonly messages: AgentMessage[];
	readonly cutIndex: number;
}

/**
 * O(N) right-to-left optimal suffix-cut selector comparing a sticky cached baseline
 * against a candidate projection. Keeps `baseline[0..cutIndex-1]` byte-identical to
 * the provider KV cache and applies `candidate[cutIndex..N-1]`.
 */
export function selectOptimalPrefixCut(input: CacheCostGateInput): OptimalCutResult {
	const orig = input.originalMessages;
	const proj = input.projectedMessages;
	const pricing = resolveCacheDiscountRatio(input.model);
	const earliest = findEarliestChangedMessageIndex(orig, proj);
	if (earliest < 0) {
		return {
			cutIndex: -1,
			messages: orig as AgentMessage[],
			decision: {
				allow: true,
				reason: "no_change",
				earliestChangedIndex: -1,
				tokensSaved: 0,
				suffixRecomputeTokens: 0,
				missPenalty: 0,
				expectedFutureSavings: 0,
				pricing,
			},
		};
	}

	const c = pricing.cacheReadRatio;
	const w = pricing.cacheWriteRatio;
	const { remainingTurns, pressureOverride, cacheExpired } = resolveGateParams(input);
	const forcePressure = typeof input.pressurePercent === "number" && input.pressurePercent >= pressureOverride;

	const len = Math.max(orig.length, proj.length);
	let cumSaved = 0;
	let cumAfter = 0;
	let bestCut = -1;
	let bestNet = 0;
	let bestSaved = 0;
	let bestAfter = 0;
	let bestPenalty = 0;
	let bestFuture = 0;
	let maxSavedCut = -1;
	let maxSaved = 0;
	let maxSavedAfter = 0;

	for (let i = len - 1; i >= earliest; i--) {
		const beforeTok = i < orig.length ? estimateSingleMessageTokens(orig[i]) : 0;
		const afterTok = i < proj.length ? estimateSingleMessageTokens(proj[i]) : 0;
		cumSaved += beforeTok - afterTok;
		cumAfter += afterTok;
		const changedHere = i >= orig.length || i >= proj.length || orig[i] !== proj[i];
		if (!changedHere || cumSaved <= 0) continue;
		if (cumSaved > maxSaved) {
			maxSaved = cumSaved;
			maxSavedCut = i;
			maxSavedAfter = cumAfter;
		}
		const evalRes = evaluateSuffixCut(cumSaved, cumAfter, c, w, remainingTurns, cacheExpired);
		if (evalRes.net > bestNet) {
			bestNet = evalRes.net;
			bestCut = i;
			bestSaved = cumSaved;
			bestAfter = cumAfter;
			bestPenalty = evalRes.missPenalty;
			bestFuture = evalRes.expectedFutureSavings;
		}
	}

	if ((forcePressure || cacheExpired || c >= 0.85) && maxSavedCut >= 0) {
		const merged =
			maxSavedCut === 0 ? (proj as AgentMessage[]) : [...orig.slice(0, maxSavedCut), ...proj.slice(maxSavedCut)];
		const evalAll = evaluateSuffixCut(maxSaved, maxSavedAfter, c, w, remainingTurns, cacheExpired);
		return {
			cutIndex: maxSavedCut,
			messages: merged,
			decision: {
				allow: true,
				reason: forcePressure ? "pressure_override" : "uncached_provider",
				earliestChangedIndex: maxSavedCut,
				tokensSaved: maxSaved,
				suffixRecomputeTokens: maxSavedAfter,
				missPenalty: evalAll.missPenalty,
				expectedFutureSavings: evalAll.expectedFutureSavings,
				pricing,
			},
		};
	}

	if (bestCut >= 0) {
		const merged = bestCut === 0 ? (proj as AgentMessage[]) : [...orig.slice(0, bestCut), ...proj.slice(bestCut)];
		return {
			cutIndex: bestCut,
			messages: merged,
			decision: {
				allow: true,
				reason: "break_even_positive",
				earliestChangedIndex: bestCut,
				tokensSaved: bestSaved,
				suffixRecomputeTokens: bestAfter,
				missPenalty: bestPenalty,
				expectedFutureSavings: bestFuture,
				pricing,
			},
		};
	}

	const evalAll = evaluateSuffixCut(Math.max(0, cumSaved), cumAfter, c, w, remainingTurns, cacheExpired);
	return {
		cutIndex: -1,
		messages: orig as AgentMessage[],
		decision: {
			allow: false,
			reason: "cache_miss_exceeds_savings",
			earliestChangedIndex: earliest,
			tokensSaved: Math.max(0, cumSaved),
			suffixRecomputeTokens: cumAfter,
			missPenalty: evalAll.missPenalty,
			expectedFutureSavings: evalAll.expectedFutureSavings,
			pricing,
		},
	};
}
