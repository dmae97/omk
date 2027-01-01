/**
 * Hybrid compaction defer gate adapted from "The Complexity Trap"
 * (JetBrains Research, NeurIPS DL4Code 2025, arXiv:2508.21433).
 *
 * When deterministic outbound masking/pruning already keeps projected context
 * comfortably below the compaction trigger, defer LLM summarization to avoid
 * summarization cost and trajectory elongation from lost failure details.
 */

export interface HybridCompactionGateInput {
	readonly unmaskedTokens: number;
	readonly projectedTokens: number;
	readonly triggerTokens: number;
	readonly emergency: boolean;
	/** Default 0.90: defer only when projected tokens sit at least 10% below trigger. */
	readonly safetyMarginRatio?: number;
}

export interface HybridCompactionGateDecision {
	readonly deferSummarization: boolean;
	readonly savedTokens: number;
	readonly thresholdTokens: number;
	readonly reason: "emergency" | "deferred_by_deterministic_reduction" | "projected_above_margin";
}

export function evaluateHybridCompactionGate(input: HybridCompactionGateInput): HybridCompactionGateDecision {
	const savedTokens = Math.max(0, input.unmaskedTokens - input.projectedTokens);
	const margin =
		typeof input.safetyMarginRatio === "number" &&
		Number.isFinite(input.safetyMarginRatio) &&
		input.safetyMarginRatio > 0 &&
		input.safetyMarginRatio <= 1
			? input.safetyMarginRatio
			: 0.9;
	const thresholdTokens = Math.floor(Math.max(0, input.triggerTokens) * margin);

	if (input.emergency) {
		return { deferSummarization: false, savedTokens, thresholdTokens, reason: "emergency" };
	}
	if (input.triggerTokens > 0 && input.projectedTokens < thresholdTokens && savedTokens > 0) {
		return {
			deferSummarization: true,
			savedTokens,
			thresholdTokens,
			reason: "deferred_by_deterministic_reduction",
		};
	}
	return { deferSummarization: false, savedTokens, thresholdTokens, reason: "projected_above_margin" };
}

export function shouldDeferCompactionWithTokenEconomy(input: {
	readonly unmaskedTokens: number;
	readonly projectedTokens: number;
	readonly triggerTokens: number;
	readonly emergency: boolean;
	readonly env?: Readonly<Record<string, string | undefined>>;
}): boolean {
	const raw = (input.env ?? process.env).OMK_TOKEN_ECONOMY?.trim().toLowerCase();
	if (raw !== "1" && raw !== "true" && raw !== "on" && raw !== "yes") return false;
	return evaluateHybridCompactionGate(input).deferSummarization;
}
