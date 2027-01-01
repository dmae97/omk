/**
 * Bounded O(W) memory & resource leak detector combining full non-overlapping
 * post-GC trough buckets, tie-corrected Mann-Kendall Z, Theil-Sen slope,
 * EWMA-baselined Page-Hinkley drift (with post-crossing reset), and O(W) handle slope.
 */

import { getHeapStatistics } from "node:v8";
import {
	classifyLeakAssessment,
	countDistinctRisingSteps,
	extractTroughs,
	getLastMemoryLeakSnapshot,
	handleSlopePerSample,
	type MemoryLeakAssessment,
	type MemoryLeakDetectorOptions,
	type MemoryLeakRemediation,
	type MemoryLeakSampleInput,
	type MemoryLeakSeverity,
	type MemoryTrendPoint,
	mannKendallTest,
	recordMemoryLeakSnapshot,
	resetMemoryLeakSnapshot,
	sanitizePositive,
	theilSenSlopeBytesPerSec,
} from "./memory-leak-stats.ts";

export { getLastMemoryLeakSnapshot, recordMemoryLeakSnapshot, resetMemoryLeakSnapshot };
export type {
	MemoryLeakAssessment,
	MemoryLeakDetectorOptions,
	MemoryLeakRemediation,
	MemoryLeakSampleInput,
	MemoryLeakSeverity,
};

const MAX_WINDOW_SIZE = 128;
const DEFAULT_WINDOW_SIZE = 40;
const DEFAULT_BUCKET_SIZE = 5;
const DEFAULT_MIN_SAMPLES = 20;
const DEFAULT_MIN_SLOPE_BPS = 64 * 1024;
const DEFAULT_MIN_STEP_BYTES = 1024 * 1024;
const DEFAULT_SUSPECT_Z = 1.65;
const DEFAULT_CONFIRMED_Z = 2.2;
const DEFAULT_MIN_RISING_SUSPECT = 2;
const DEFAULT_MIN_RISING_CONFIRMED = 3;
const DEFAULT_MIN_HANDLE_SLOPE = 0.05;
const DEFAULT_PH_DELTA_BYTES = 512 * 1024;
const DEFAULT_PH_THRESHOLD_BYTES = 12 * 1024 * 1024;
const PH_EWMA_ALPHA = 0.25;
const MAX_ETA_MS = 24 * 60 * 60 * 1000;

/** Fixed-window streaming leak detector (strict O(W) memory, W <= 128). */
export class MemoryLeakDetector {
	private readonly windowSize: number;
	private readonly bucketSize: number;
	private readonly minSamples: number;
	private readonly minLeakSlopeBps: number;
	private readonly minTroughStepBytes: number;
	private readonly suspectZ: number;
	private readonly confirmedZ: number;
	private readonly minRisingSuspect: number;
	private readonly minRisingConfirmed: number;
	private readonly minHandleSlope: number;
	private readonly memoryLimitBytes: number | undefined;
	private readonly phDeltaBytes: number;
	private readonly phThresholdBytes: number;

	private readonly ring: MemoryTrendPoint[] = [];
	private lastTimestampMs = Number.NEGATIVE_INFINITY;
	private totalSamples = 0;
	private lastPhBucket = -1;
	private phEwmaBytes = 0;
	private phReady = false;
	private phSum = 0;
	private phMinSum = 0;
	private lastPhScore = 0;
	private lastAssessment: MemoryLeakAssessment;

	constructor(options: MemoryLeakDetectorOptions = {}) {
		this.windowSize = Math.min(
			MAX_WINDOW_SIZE,
			Math.floor(sanitizePositive(options.windowSize, DEFAULT_WINDOW_SIZE, 8)),
		);
		this.bucketSize = Math.floor(sanitizePositive(options.bucketSize, DEFAULT_BUCKET_SIZE, 1));
		this.minSamples = Math.min(
			this.windowSize,
			Math.floor(sanitizePositive(options.minSamples, DEFAULT_MIN_SAMPLES, 4)),
		);
		this.minLeakSlopeBps = sanitizePositive(options.minLeakSlopeBytesPerSec, DEFAULT_MIN_SLOPE_BPS, 1);
		this.minTroughStepBytes = sanitizePositive(options.minTroughStepBytes, DEFAULT_MIN_STEP_BYTES, 1);
		this.suspectZ = sanitizePositive(options.suspectZ, DEFAULT_SUSPECT_Z, 0.1);
		this.confirmedZ = Math.max(this.suspectZ, sanitizePositive(options.confirmedZ, DEFAULT_CONFIRMED_Z, 0.1));
		this.minRisingSuspect = Math.floor(
			sanitizePositive(options.minRisingStepsSuspect, DEFAULT_MIN_RISING_SUSPECT, 1),
		);
		this.minRisingConfirmed = Math.max(
			this.minRisingSuspect,
			Math.floor(sanitizePositive(options.minRisingStepsConfirmed, DEFAULT_MIN_RISING_CONFIRMED, 1)),
		);
		this.minHandleSlope = sanitizePositive(options.minHandleSlope, DEFAULT_MIN_HANDLE_SLOPE, 0.001);
		this.memoryLimitBytes =
			options.memoryLimitBytes !== undefined &&
			Number.isFinite(options.memoryLimitBytes) &&
			options.memoryLimitBytes > 0
				? options.memoryLimitBytes
				: undefined;
		this.phDeltaBytes = sanitizePositive(options.pageHinkleyDeltaBytes, DEFAULT_PH_DELTA_BYTES, 1);
		this.phThresholdBytes = sanitizePositive(options.pageHinkleyThresholdBytes, DEFAULT_PH_THRESHOLD_BYTES, 1);
		this.lastAssessment = this.emptyAssessment("insufficient_samples");
	}

	private emptyAssessment(reason: string): MemoryLeakAssessment {
		return {
			severity: "healthy",
			sampleCount: this.ring.length,
			troughCount: 0,
			slopeBytesPerSec: 0,
			mannKendallZ: 0,
			risingTroughSteps: 0,
			handleSlopePerSample: 0,
			pageHinkleyScore: 0,
			etaToLimitMs: null,
			remediation: "none",
			reason,
		};
	}

	private updatePageHinkley(troughBytes: number): number {
		if (!this.phReady) {
			this.phEwmaBytes = troughBytes;
			this.phReady = true;
			return 0;
		}
		this.phSum += troughBytes - this.phEwmaBytes - this.phDeltaBytes;
		this.phEwmaBytes += PH_EWMA_ALPHA * (troughBytes - this.phEwmaBytes);
		if (this.phSum < this.phMinSum) this.phMinSum = this.phSum;
		const score = Math.max(0, this.phSum - this.phMinSum);
		if (score >= this.phThresholdBytes) {
			this.phSum = 0;
			this.phMinSum = 0;
		}
		return score;
	}

	private computeEtaMs(currentBytes: number, slopeBps: number): number | null {
		if (this.memoryLimitBytes === undefined || slopeBps <= 0) return null;
		const remaining = this.memoryLimitBytes - currentBytes;
		if (remaining <= 0) return 0;
		const etaMs = (remaining / slopeBps) * 1000;
		return Number.isFinite(etaMs) && etaMs <= MAX_ETA_MS ? Math.round(etaMs) : null;
	}

	observe(input: MemoryLeakSampleInput): MemoryLeakAssessment {
		if (
			!Number.isFinite(input.timestampMs) ||
			!Number.isFinite(input.bytes) ||
			input.bytes < 0 ||
			input.timestampMs <= this.lastTimestampMs
		) {
			return this.lastAssessment;
		}
		const liveHandles =
			input.liveHandles !== undefined && Number.isFinite(input.liveHandles) && input.liveHandles >= 0
				? input.liveHandles
				: 0;
		this.lastTimestampMs = input.timestampMs;
		this.totalSamples += 1;
		this.ring.push({ timestampMs: input.timestampMs, bytes: input.bytes, liveHandles });
		if (this.ring.length > this.windowSize) this.ring.shift();

		// Update EWMA-baselined Page-Hinkley strictly once per completed non-overlapping bucket.
		const completedBucket = Math.floor(this.totalSamples / this.bucketSize);
		if (completedBucket > this.lastPhBucket && this.totalSamples >= this.bucketSize) {
			this.lastPhBucket = completedBucket;
			let minBytes = Number.POSITIVE_INFINITY;
			for (let i = Math.max(0, this.ring.length - this.bucketSize); i < this.ring.length; i++) {
				const b = this.ring[i]!.bytes;
				if (b < minBytes) minBytes = b;
			}
			if (Number.isFinite(minBytes)) this.lastPhScore = this.updatePageHinkley(minBytes);
		}

		if (this.ring.length < this.minSamples) {
			this.lastAssessment = this.emptyAssessment("insufficient_samples");
			return this.lastAssessment;
		}

		const troughs = extractTroughs(this.ring, this.bucketSize);
		const troughBytes = troughs.map((p) => p.bytes);
		const mk = mannKendallTest(troughBytes);
		const slopeBps = theilSenSlopeBytesPerSec(troughs);
		const bucketDtSec =
			troughs.length >= 2
				? Math.max(
						0.001,
						(troughs[troughs.length - 1]!.timestampMs - troughs[0]!.timestampMs) / 1000 / (troughs.length - 1),
					)
				: 1;
		const effMinStep = Math.min(this.minTroughStepBytes, Math.max(64 * 1024, this.minLeakSlopeBps * bucketDtSec));
		const risingSteps = countDistinctRisingSteps(troughBytes, effMinStep);
		const handleSlope = handleSlopePerSample(this.ring);
		const phScore = this.lastPhScore;
		const etaToLimitMs = this.computeEtaMs(input.bytes, slopeBps);

		const { severity, remediation, reason } = classifyLeakAssessment({
			z: mk.z,
			confirmedZ: this.confirmedZ,
			suspectZ: this.suspectZ,
			slopeBps,
			minLeakSlopeBps: this.minLeakSlopeBps,
			risingSteps,
			minRisingConfirmed: this.minRisingConfirmed,
			minRisingSuspect: this.minRisingSuspect,
			phScore,
			phThresholdBytes: this.phThresholdBytes,
			handleSlope,
			minHandleSlope: this.minHandleSlope,
			etaToLimitMs,
		});

		this.lastAssessment = {
			severity,
			sampleCount: this.ring.length,
			troughCount: troughs.length,
			slopeBytesPerSec: Number(slopeBps.toFixed(2)),
			mannKendallZ: Number(mk.z.toFixed(4)),
			risingTroughSteps: risingSteps,
			handleSlopePerSample: Number(handleSlope.toFixed(4)),
			pageHinkleyScore: Math.round(phScore),
			etaToLimitMs,
			remediation,
			reason,
		};
		return this.lastAssessment;
	}

	latest(): MemoryLeakAssessment {
		return this.lastAssessment;
	}
}

const ON_VALUES = new Set(["1", "true", "on", "yes", "enable", "enabled", "shadow", "enforce", "always"]);

/** Opt-in subagent settlement hook gated by `OMK_SUBAGENT_MEMORY_GUARD` / `OMK_LEAK_DETECTOR`. */
export function createSubagentMemoryGuardHook(
	env: Readonly<Record<string, string | undefined>>,
	onHibernate: (forceAll: boolean) => Promise<number> | number,
): ((liveHandles: number) => Promise<void>) | undefined {
	const guardOn = ON_VALUES.has(env.OMK_SUBAGENT_MEMORY_GUARD?.trim().toLowerCase() ?? "");
	const leakOn = ON_VALUES.has(env.OMK_LEAK_DETECTOR?.trim().toLowerCase() ?? "");
	if (!guardOn && !leakOn) return undefined;
	const limitBytes = Math.floor(getHeapStatistics().heap_size_limit * 0.85);
	const detector = new MemoryLeakDetector({ memoryLimitBytes: limitBytes });
	let prevTs = 0;
	return async (liveHandles: number) => {
		const ts = Math.max(performance.now(), prevTs + 0.001);
		prevTs = ts;
		const mem = process.memoryUsage();
		const assessment = detector.observe({ timestampMs: ts, bytes: mem.heapUsed + mem.external, liveHandles });
		recordMemoryLeakSnapshot(assessment);
		if (guardOn && (assessment.severity === "suspect" || assessment.severity === "confirmed_leak")) {
			await onHibernate(assessment.severity === "confirmed_leak");
		}
	};
}
