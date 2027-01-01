/**
 * Pure non-parametric statistical kernels for GC-sawtooth-immune memory leak detection.
 *
 * Uses full non-overlapping post-GC trough buckets, exact tie-corrected
 * Mann-Kendall trend Z, Theil-Sen pairwise median slope (29.3% breakdown point),
 * O(W) linear handle slope, and sustained rising-step counting.
 */

export type MemoryLeakSeverity = "healthy" | "suspect" | "confirmed_leak";
export type MemoryLeakRemediation = "none" | "hibernate_idle_subagents" | "evict_caches" | "abort_leaking_worker";

export interface MemoryLeakDetectorOptions {
	readonly windowSize?: number;
	readonly bucketSize?: number;
	readonly minSamples?: number;
	readonly minLeakSlopeBytesPerSec?: number;
	readonly minTroughStepBytes?: number;
	readonly suspectZ?: number;
	readonly confirmedZ?: number;
	readonly minRisingStepsSuspect?: number;
	readonly minRisingStepsConfirmed?: number;
	readonly minHandleSlope?: number;
	readonly memoryLimitBytes?: number;
	readonly pageHinkleyDeltaBytes?: number;
	readonly pageHinkleyThresholdBytes?: number;
}

export interface MemoryLeakSampleInput {
	readonly timestampMs: number;
	readonly bytes: number;
	readonly liveHandles?: number;
}

export interface MemoryLeakAssessment {
	readonly severity: MemoryLeakSeverity;
	readonly sampleCount: number;
	readonly troughCount: number;
	readonly slopeBytesPerSec: number;
	readonly mannKendallZ: number;
	readonly risingTroughSteps: number;
	readonly handleSlopePerSample: number;
	readonly pageHinkleyScore: number;
	readonly etaToLimitMs: number | null;
	readonly remediation: MemoryLeakRemediation;
	readonly reason: string;
}

export interface MemoryTrendPoint {
	readonly timestampMs: number;
	readonly bytes: number;
	readonly liveHandles: number;
}

export interface MannKendallResult {
	readonly s: number;
	readonly variance: number;
	readonly z: number;
	readonly n: number;
}

/**
 * Partition samples into full non-overlapping buckets of `bucketSize` and return
 * each bucket's finite minimum-byte point (post-GC trough). Incomplete trailing
 * buckets are omitted so transient peaks or bursts cannot spoof a trough.
 */
export function extractTroughs(points: readonly MemoryTrendPoint[], bucketSize = 5): MemoryTrendPoint[] {
	const size = Number.isFinite(bucketSize) ? Math.max(1, Math.floor(bucketSize)) : 5;
	if (points.length < size) return [];
	const out: MemoryTrendPoint[] = [];
	for (let i = 0; i + size <= points.length; i += size) {
		let minPt: MemoryTrendPoint | undefined;
		for (let j = i; j < i + size; j++) {
			const candidate = points[j]!;
			if (!Number.isFinite(candidate.bytes) || !Number.isFinite(candidate.timestampMs)) continue;
			if (!minPt || candidate.bytes < minPt.bytes) minPt = candidate;
		}
		if (minPt) out.push(minPt);
	}
	return out;
}

/**
 * Exact tie-corrected Mann-Kendall trend test with continuity correction.
 * Returns z=0 safely when n < 4 or variance <= 0 (constant/degenerate input).
 */
export function mannKendallTest(values: readonly number[]): MannKendallResult {
	const finite = values.filter((v) => Number.isFinite(v));
	const n = finite.length;
	if (n < 4) return { s: 0, variance: 0, z: 0, n };

	let s = 0;
	for (let i = 0; i < n - 1; i++) {
		const xi = finite[i]!;
		for (let j = i + 1; j < n; j++) {
			const xj = finite[j]!;
			if (xj > xi) s += 1;
			else if (xj < xi) s -= 1;
		}
	}

	const sorted = [...finite].sort((a, b) => a - b);
	let tieCorrection = 0;
	let run = 1;
	for (let i = 1; i <= n; i++) {
		if (i < n && sorted[i] === sorted[i - 1]) {
			run += 1;
		} else {
			if (run > 1) tieCorrection += run * (run - 1) * (2 * run + 5);
			run = 1;
		}
	}

	const variance = (n * (n - 1) * (2 * n + 5) - tieCorrection) / 18;
	if (!(variance > 0) || !Number.isFinite(variance)) return { s, variance: 0, z: 0, n };
	const sd = Math.sqrt(variance);
	const z = s > 0 ? (s - 1) / sd : s < 0 ? (s + 1) / sd : 0;
	return { s, variance, z, n };
}

/** Exact Theil-Sen pairwise median slope in bytes/sec (skips non-positive dt and non-finite points). */
export function theilSenSlopeBytesPerSec(points: readonly MemoryTrendPoint[]): number {
	const slopes: number[] = [];
	for (let i = 0; i < points.length - 1; i++) {
		const pi = points[i]!;
		if (!Number.isFinite(pi.timestampMs) || !Number.isFinite(pi.bytes)) continue;
		for (let j = i + 1; j < points.length; j++) {
			const pj = points[j]!;
			if (!Number.isFinite(pj.timestampMs) || !Number.isFinite(pj.bytes)) continue;
			const dtSec = (pj.timestampMs - pi.timestampMs) / 1000;
			if (dtSec > 0) slopes.push((pj.bytes - pi.bytes) / dtSec);
		}
	}
	if (slopes.length === 0) return 0;
	slopes.sort((a, b) => a - b);
	const mid = slopes.length >> 1;
	const med = slopes.length % 2 === 1 ? slopes[mid]! : (slopes[mid - 1]! + slopes[mid]!) / 2;
	return Number.isFinite(med) ? med : 0;
}

/** O(W) OLS slope of live handle counts per sample index (strictly O(1) extra memory). */
export function handleSlopePerSample(points: readonly MemoryTrendPoint[]): number {
	let count = 0;
	let sumX = 0;
	let sumY = 0;
	for (let i = 0; i < points.length; i++) {
		const h = points[i]!.liveHandles;
		if (!Number.isFinite(h)) continue;
		count += 1;
		sumX += i;
		sumY += h;
	}
	if (count < 2) return 0;
	const meanX = sumX / count;
	const meanY = sumY / count;
	let num = 0;
	let den = 0;
	for (let i = 0; i < points.length; i++) {
		const h = points[i]!.liveHandles;
		if (!Number.isFinite(h)) continue;
		const dx = i - meanX;
		num += dx * (h - meanY);
		den += dx * dx;
	}
	if (!(den > 0)) return 0;
	const slope = num / den;
	return Number.isFinite(slope) ? slope : 0;
}

/** Count distinct consecutive upward transitions across troughs exceeding `minStepBytes`. */
export function countDistinctRisingSteps(values: readonly number[], minStepBytes: number): number {
	const threshold = Number.isFinite(minStepBytes) ? Math.max(0, minStepBytes) : 0;
	let rising = 0;
	for (let i = 1; i < values.length; i++) {
		const prev = values[i - 1]!;
		const cur = values[i]!;
		if (Number.isFinite(prev) && Number.isFinite(cur) && cur - prev >= threshold) {
			rising += 1;
		}
	}
	return rising;
}

export function sanitizePositive(raw: number | undefined, fallback: number, min: number): number {
	return raw === undefined || !Number.isFinite(raw) ? fallback : Math.max(min, raw);
}

let lastSnapshot: MemoryLeakAssessment | undefined;
export function recordMemoryLeakSnapshot(assessment: MemoryLeakAssessment): void {
	lastSnapshot = assessment;
}
export function getLastMemoryLeakSnapshot(): MemoryLeakAssessment | undefined {
	return lastSnapshot;
}
export function resetMemoryLeakSnapshot(): void {
	lastSnapshot = undefined;
}

export interface LeakClassificationInput {
	readonly z: number;
	readonly confirmedZ: number;
	readonly suspectZ: number;
	readonly slopeBps: number;
	readonly minLeakSlopeBps: number;
	readonly risingSteps: number;
	readonly minRisingConfirmed: number;
	readonly minRisingSuspect: number;
	readonly phScore: number;
	readonly phThresholdBytes: number;
	readonly handleSlope: number;
	readonly minHandleSlope: number;
	readonly etaToLimitMs: number | null;
}

export function classifyLeakAssessment(p: LeakClassificationInput): {
	severity: MemoryLeakSeverity;
	remediation: MemoryLeakRemediation;
	reason: string;
} {
	const confirmed = p.z >= p.confirmedZ && p.slopeBps >= p.minLeakSlopeBps && p.risingSteps >= p.minRisingConfirmed;
	const phHit = p.phScore >= p.phThresholdBytes;
	const handleHit = p.handleSlope >= p.minHandleSlope;
	if (confirmed) {
		const remediation: MemoryLeakRemediation =
			p.etaToLimitMs !== null && p.etaToLimitMs <= 120_000
				? "abort_leaking_worker"
				: phHit || handleHit
					? "evict_caches"
					: "hibernate_idle_subagents";
		const reason =
			phHit && handleHit
				? "sustained_trough_ph_and_handle_leak"
				: handleHit
					? "sustained_trough_and_handle_leak"
					: phHit
						? "sustained_trough_and_ph_drift"
						: "sustained_post_gc_trough_leak";
		return { severity: "confirmed_leak", remediation, reason };
	}
	const suspect =
		(p.z >= p.suspectZ && p.slopeBps >= p.minLeakSlopeBps * 0.5 && p.risingSteps >= p.minRisingSuspect) ||
		(p.handleSlope >= p.minHandleSlope * 2 && p.slopeBps > 0 && p.risingSteps >= 1);
	if (suspect) {
		return { severity: "suspect", remediation: "hibernate_idle_subagents", reason: "rising_trough_or_handle_drift" };
	}
	return { severity: "healthy", remediation: "none", reason: "stable_post_gc_troughs" };
}
