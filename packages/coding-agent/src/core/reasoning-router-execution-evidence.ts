/**
 * Execution-evidence attribution ledger for reasoning-router policy evaluation (N22).
 *
 * Kept strictly separate from the privacy-safe feedback ledger (`router-feedback-collector.ts`):
 * binds each verified execution attempt to:
 *   attemptId + activePolicyHash + evaluationVersion + workloadId/partition + verifiedOutcome + retry-inclusive cost & latency.
 *
 * Enforces attribution hygiene:
 * - deduplicates repeated `attemptId` submissions;
 * - isolates late/stale results from prior policy hashes or evaluation versions;
 * - prevents holdout partition records from contaminating held-in / calibration selection;
 * - respects N28 pricing certainty (`unknown` pricing never counts as $0 cost advantage).
 */

import type { ModelPricingStatus } from "omk-ai";

export const ROUTER_EXECUTION_EVIDENCE_SCHEMA_VERSION = "router-execution-evidence/v1" as const;

export type RouterEvidencePartition = "held-in" | "holdout" | "live";
export type RouterVerifiedOutcome = "verified_pass" | "verified_fail" | "false_completion" | "aborted";

export interface RouterExecutionEvidenceRecord {
	readonly schemaVersion: typeof ROUTER_EXECUTION_EVIDENCE_SCHEMA_VERSION;
	readonly attemptId: string;
	readonly activePolicyHash: string;
	readonly evaluationVersion: string;
	readonly workloadId: string;
	readonly partition: RouterEvidencePartition;
	readonly verifiedOutcome: RouterVerifiedOutcome;
	/** Retry attempts included in `totalCostUsd` and `latencyMs`. */
	readonly retries: number;
	/** Total retry-inclusive USD cost, or `null` when `pricingStatus === "unknown"` (N28). */
	readonly totalCostUsd: number | null;
	readonly pricingStatus: ModelPricingStatus;
	readonly latencyMs: number;
}

export interface RouterExecutionAttributionSummary {
	readonly policyHash: string;
	readonly evaluationVersion: string;
	readonly partition: RouterEvidencePartition;
	readonly acceptedAttempts: number;
	readonly verifiedPasses: number;
	readonly verifiedFails: number;
	readonly falseCompletions: number;
	readonly aborted: number;
	readonly totalRetries: number;
	/** Sum of retry-inclusive USD cost across confirmed-priced (`known` | `free`) attempts only. */
	readonly comparableCostUsd: number;
	readonly comparableCostAttempts: number;
	/** Count of attempts with `pricingStatus === "unknown"` excluded from cost comparisons (N28). */
	readonly unknownPricingAttempts: number;
	readonly totalLatencyMs: number;
	readonly meanLatencyMs: number;
	readonly duplicateAttempts: number;
	readonly staleGenerationDropped: number;
	readonly holdoutMismatchDropped: number;
	readonly malformedDropped: number;
}

const VALID_PARTITIONS = new Set<RouterEvidencePartition>(["held-in", "holdout", "live"]);
const VALID_OUTCOMES = new Set<RouterVerifiedOutcome>([
	"verified_pass",
	"verified_fail",
	"false_completion",
	"aborted",
]);
const VALID_PRICING = new Set<ModelPricingStatus>(["known", "free", "unknown"]);
const NON_EMPTY_ID = /^[a-zA-Z0-9._:/-]{1,128}$/;

export function isRouterExecutionEvidenceRecord(value: unknown): value is RouterExecutionEvidenceRecord {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	if (v.schemaVersion !== ROUTER_EXECUTION_EVIDENCE_SCHEMA_VERSION) return false;
	if (typeof v.attemptId !== "string" || !NON_EMPTY_ID.test(v.attemptId)) return false;
	if (typeof v.activePolicyHash !== "string" || !NON_EMPTY_ID.test(v.activePolicyHash)) return false;
	if (typeof v.evaluationVersion !== "string" || !NON_EMPTY_ID.test(v.evaluationVersion)) return false;
	if (typeof v.workloadId !== "string" || !NON_EMPTY_ID.test(v.workloadId)) return false;
	if (!VALID_PARTITIONS.has(v.partition as RouterEvidencePartition)) return false;
	if (!VALID_OUTCOMES.has(v.verifiedOutcome as RouterVerifiedOutcome)) return false;
	if (typeof v.retries !== "number" || !Number.isSafeInteger(v.retries) || v.retries < 0) return false;
	if (!VALID_PRICING.has(v.pricingStatus as ModelPricingStatus)) return false;
	if (v.pricingStatus === "unknown") {
		if (v.totalCostUsd !== null) return false;
	} else {
		if (typeof v.totalCostUsd !== "number" || !Number.isFinite(v.totalCostUsd) || v.totalCostUsd < 0) return false;
		if (v.pricingStatus === "free" && v.totalCostUsd !== 0) return false;
	}
	if (typeof v.latencyMs !== "number" || !Number.isFinite(v.latencyMs) || v.latencyMs < 0) return false;
	return true;
}

/**
 * Attribute raw execution evidence records to one exact `(policyHash, evaluationVersion, partition)`
 * while deduplicating retries/duplicate attemptIds, rejecting late prior-generation records,
 * and isolating holdout contamination.
 */
export function attributeRouterExecutionEvidence(
	records: readonly unknown[],
	filter: {
		readonly expectedPolicyHash: string;
		readonly expectedEvaluationVersion: string;
		readonly expectedPartition: RouterEvidencePartition;
	},
): {
	readonly records: readonly RouterExecutionEvidenceRecord[];
	readonly summary: RouterExecutionAttributionSummary;
} {
	const seenAttempts = new Set<string>();
	const attributed: RouterExecutionEvidenceRecord[] = [];
	let verifiedPasses = 0;
	let verifiedFails = 0;
	let falseCompletions = 0;
	let aborted = 0;
	let totalRetries = 0;
	let comparableCostUsd = 0;
	let comparableCostAttempts = 0;
	let unknownPricingAttempts = 0;
	let totalLatencyMs = 0;
	let duplicateAttempts = 0;
	let staleGenerationDropped = 0;
	let holdoutMismatchDropped = 0;
	let malformedDropped = 0;

	for (const raw of records) {
		if (!isRouterExecutionEvidenceRecord(raw)) {
			malformedDropped += 1;
			continue;
		}
		if (
			raw.activePolicyHash !== filter.expectedPolicyHash ||
			raw.evaluationVersion !== filter.expectedEvaluationVersion
		) {
			staleGenerationDropped += 1;
			continue;
		}
		if (raw.partition !== filter.expectedPartition) {
			holdoutMismatchDropped += 1;
			continue;
		}
		if (seenAttempts.has(raw.attemptId)) {
			duplicateAttempts += 1;
			continue;
		}
		seenAttempts.add(raw.attemptId);
		attributed.push(raw);

		if (raw.verifiedOutcome === "verified_pass") verifiedPasses += 1;
		else if (raw.verifiedOutcome === "verified_fail") verifiedFails += 1;
		else if (raw.verifiedOutcome === "false_completion") falseCompletions += 1;
		else aborted += 1;

		totalRetries += raw.retries;
		totalLatencyMs += raw.latencyMs;
		if (raw.pricingStatus === "unknown" || raw.totalCostUsd === null) {
			unknownPricingAttempts += 1;
		} else {
			comparableCostUsd += raw.totalCostUsd;
			comparableCostAttempts += 1;
		}
	}

	const acceptedAttempts = attributed.length;
	return {
		records: attributed,
		summary: {
			policyHash: filter.expectedPolicyHash,
			evaluationVersion: filter.expectedEvaluationVersion,
			partition: filter.expectedPartition,
			acceptedAttempts,
			verifiedPasses,
			verifiedFails,
			falseCompletions,
			aborted,
			totalRetries,
			comparableCostUsd,
			comparableCostAttempts,
			unknownPricingAttempts,
			totalLatencyMs,
			meanLatencyMs: acceptedAttempts === 0 ? 0 : totalLatencyMs / acceptedAttempts,
			duplicateAttempts,
			staleGenerationDropped,
			holdoutMismatchDropped,
			malformedDropped,
		},
	};
}
