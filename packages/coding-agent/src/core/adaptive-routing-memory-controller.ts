/**
 * P2-1: Measured telemetry -> adaptive routing promotion & memory retention controller.
 *
 * Delegates routing policy promotion to `evaluateRouterTaskPromotion` (preserving the 210/210
 * gold regression guard, N28 unknown-pricing guard, and explicit human approval) and scales
 * verified memory retention strictly under measured RSS pressure while preserving N25 safety.
 */
import {
	DEFAULT_ROUTER_TASK_PROMOTION_POLICY,
	evaluateRouterTaskPromotion,
	type RouterTaskPromotionEvidence,
	type RouterTaskPromotionPolicy,
	type RouterTaskPromotionVerdict,
} from "./reasoning-router-task-promotion.ts";
import {
	type MemoryPruneContext,
	type MemoryPruneResult,
	pruneVerifiedMemoryDirectory,
} from "./verified-memory-prune.ts";

export interface MemoryPressureSnapshot {
	readonly rssBytes: number;
	readonly rssBudgetBytes: number;
	readonly baseMaxRecords: number;
	readonly minMaxRecords: number;
	/** RSS ratio above which retention begins tightening toward `minMaxRecords`. Default 0.7. */
	readonly pressureThresholdRatio?: number;
}

export interface AdaptiveRoutingAndMemoryInput {
	readonly currentPolicyHash: string;
	readonly routingEvidence: RouterTaskPromotionEvidence;
	readonly routingPolicy?: RouterTaskPromotionPolicy;
	readonly memoryPressure: MemoryPressureSnapshot;
	readonly memoryPrune?: Omit<MemoryPruneContext, "maxKeptRecords">;
}

export interface AdaptiveRoutingAndMemoryDecision {
	readonly schemaVersion: "omk.adaptive-routing-memory.v1";
	readonly routing: {
		readonly action: "promote" | "hold";
		readonly nextPolicyHash: string;
		readonly rollbackPolicyHash: string;
		readonly verdict: RouterTaskPromotionVerdict;
	};
	readonly memory: {
		readonly rssRatio: number;
		readonly targetMaxRecords: number;
		readonly prune: MemoryPruneResult | null;
	};
}

/** Monotonically tighten verified-memory record cap once RSS passes `pressureThresholdRatio`. */
export function computeAdaptiveMemoryRecordCap(pressure: MemoryPressureSnapshot): number {
	const base = Math.max(0, Math.floor(pressure.baseMaxRecords));
	const floor = Math.min(base, Math.max(0, Math.floor(pressure.minMaxRecords)));
	if (
		pressure.rssBudgetBytes <= 0 ||
		!Number.isFinite(pressure.rssBytes) ||
		!Number.isFinite(pressure.rssBudgetBytes)
	) {
		return floor;
	}
	const threshold = pressure.pressureThresholdRatio ?? 0.7;
	const ratio = Math.max(0, pressure.rssBytes / pressure.rssBudgetBytes);
	if (ratio <= threshold) return base;
	if (ratio >= 1) return floor;
	const span = Math.max(1e-6, 1 - threshold);
	const fraction = Math.min(1, Math.max(0, (ratio - threshold) / span));
	return Math.max(floor, Math.round(base - fraction * (base - floor)));
}

export function evaluateAdaptiveRoutingAndMemory(
	input: AdaptiveRoutingAndMemoryInput,
): AdaptiveRoutingAndMemoryDecision {
	const verdict = evaluateRouterTaskPromotion(
		input.routingEvidence,
		input.routingPolicy ?? DEFAULT_ROUTER_TASK_PROMOTION_POLICY,
	);
	const canPromote = verdict.promote && input.routingEvidence.policyContentHash !== null;
	const nextPolicyHash = canPromote ? (input.routingEvidence.policyContentHash as string) : input.currentPolicyHash;
	const targetMaxRecords = computeAdaptiveMemoryRecordCap(input.memoryPressure);
	const rssRatio =
		input.memoryPressure.rssBudgetBytes > 0
			? Number((input.memoryPressure.rssBytes / input.memoryPressure.rssBudgetBytes).toFixed(4))
			: 1;
	const prune = input.memoryPrune
		? pruneVerifiedMemoryDirectory({ ...input.memoryPrune, maxKeptRecords: targetMaxRecords })
		: null;
	return {
		schemaVersion: "omk.adaptive-routing-memory.v1",
		routing: {
			action: canPromote ? "promote" : "hold",
			nextPolicyHash,
			rollbackPolicyHash: input.currentPolicyHash,
			verdict,
		},
		memory: {
			rssRatio,
			targetMaxRecords,
			prune,
		},
	};
}
