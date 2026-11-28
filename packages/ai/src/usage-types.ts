/**
 * Distinguishes confirmed paid pricing, confirmed free pricing, and unconfirmed
 * placeholder pricing so unknown rates are never treated as $0 / free in routing or benchmarks.
 */
export type ModelPricingStatus = "known" | "free" | "unknown";

/** Per-request cost breakdown in USD, carried on `Usage.cost`. */
export interface UsageCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	/**
	 * Amount the provider reports it actually billed for this request, in USD.
	 * Only set when the provider returns it (xAI `cost_in_usd_ticks`); `total`
	 * stays the catalog-price estimate so its parts keep summing to it.
	 */
	billed?: number;
	/**
	 * Pricing certainty for this catalog-price estimate:
	 * - `"known"`: computed from confirmed positive catalog rates.
	 * - `"free"`: model is explicitly confirmed free ($0).
	 * - `"unknown"`: catalog rates are unconfirmed; callers must not treat as free or $0 cost advantage.
	 */
	pricingStatus?: ModelPricingStatus;
}
