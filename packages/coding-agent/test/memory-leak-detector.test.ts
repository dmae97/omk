import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MemoryLeakDetector } from "../src/core/memory-leak-detector.ts";
import {
	countDistinctRisingSteps,
	extractTroughs,
	mannKendallTest,
	theilSenSlopeBytesPerSec,
} from "../src/core/memory-leak-stats.ts";

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const MiB = 1024 * 1024;
const DT = 5_000;

function runTrace(points: Array<{ timestampMs: number; bytes: number; liveHandles: number }>, limitBytes?: number) {
	const detector = new MemoryLeakDetector({ memoryLimitBytes: limitBytes });
	let latest = detector.latest();
	for (const pt of points) latest = detector.observe(pt);
	return latest;
}

describe("MemoryLeakDetector (Cycle 2)", () => {
	it("achieves 100% TPR and 0% FPR across 120-trace 6-regime adversarial corpus", () => {
		let tp = 0;
		let fp = 0;
		let tn = 0;
		let fn = 0;
		for (let i = 0; i < 20; i++) {
			const r1 = mulberry32(1000 + i);
			const constant = Array.from({ length: 40 }, (_, k) => ({
				timestampMs: k * DT,
				bytes: (100 + (r1() - 0.5) * 4) * MiB,
				liveHandles: 4,
			}));
			const r2 = mulberry32(2000 + i);
			const sawtooth = Array.from({ length: 40 }, (_, k) => ({
				timestampMs: k * DT,
				bytes: (100 + ((k + (i % 5)) % 7) * 7.5 + (r2() - 0.5) * 2) * MiB,
				liveHandles: 4 + ((k + i) % 3 === 0 ? 1 : 0),
			}));
			const r3 = mulberry32(3000 + i);
			const stepAt = 8 + (i % 10);
			const plateau = Array.from({ length: 40 }, (_, k) => ({
				timestampMs: k * DT,
				bytes: (100 + (k >= stepAt ? 60 : 0) + (r3() - 0.5) * 3) * MiB,
				liveHandles: k >= stepAt ? 6 : 4,
			}));
			const r4 = mulberry32(4000 + i);
			const bursts = Array.from({ length: 40 }, (_, k) => ({
				timestampMs: k * DT,
				bytes: (100 + (k === 12 || k === 25 || k === 33 ? 95 + r4() * 30 : 0) + (r4() - 0.5) * 4) * MiB,
				liveHandles: k === 12 || k === 25 ? 8 : 4,
			}));
			for (const neg of [constant, sawtooth, plateau, bursts]) {
				const res = runTrace(neg);
				if (res.severity === "confirmed_leak") fp += 1;
				else tn += 1;
			}

			const r5 = mulberry32(5000 + i);
			const leakRate = 1.0 + r5() * 0.8;
			const slowLeak = Array.from({ length: 40 }, (_, k) => ({
				timestampMs: k * DT,
				bytes: (100 + k * leakRate + (k % 5) * 8 + (r5() - 0.5) * 2) * MiB,
				liveHandles: 4 + Math.floor(k / 10),
			}));
			const r6 = mulberry32(6000 + i);
			const accelLeak = Array.from({ length: 40 }, (_, k) => ({
				timestampMs: k * DT,
				bytes: (100 + 0.08 * k * k + (k % 4) * 6 + (r6() - 0.5) * 5) * MiB,
				liveHandles: 4 + Math.floor(k / 5),
			}));
			for (const pos of [slowLeak, accelLeak]) {
				const res = runTrace(pos);
				if (res.severity === "confirmed_leak") tp += 1;
				else fn += 1;
			}
		}
		expect({ tp, fp, tn, fn }).toEqual({ tp: 40, fp: 0, tn: 80, fn: 0 });
	});

	it("ignores NaN, Infinity, negative bytes, and non-monotonic timestamps safely", () => {
		const detector = new MemoryLeakDetector({ minSamples: 8, windowSize: 16 });
		expect(detector.observe({ timestampMs: Number.NaN, bytes: 100 * MiB }).severity).toBe("healthy");
		expect(detector.observe({ timestampMs: 1_000, bytes: Number.POSITIVE_INFINITY }).severity).toBe("healthy");
		expect(detector.observe({ timestampMs: 2_000, bytes: -5 }).severity).toBe("healthy");
		expect(detector.observe({ timestampMs: 5_000, bytes: 100 * MiB }).sampleCount).toBe(1);
		expect(detector.observe({ timestampMs: 5_000, bytes: 120 * MiB }).sampleCount).toBe(1);
		expect(detector.observe({ timestampMs: 4_000, bytes: 140 * MiB }).sampleCount).toBe(1);
	});

	it("computes imminent ETA and selects abort_leaking_worker when nearing memory limit", () => {
		const pts = Array.from({ length: 40 }, (_, k) => ({
			timestampMs: k * DT,
			bytes: (100 + k * 2) * MiB,
			liveHandles: 4 + k,
		}));
		const res = runTrace(pts, 200 * MiB);
		expect(res.severity).toBe("confirmed_leak");
		expect(res.remediation).toBe("abort_leaking_worker");
		expect(res.etaToLimitMs).not.toBeNull();
		expect(res.etaToLimitMs!).toBeLessThanOrEqual(120_000);
	});

	it("handles tie-corrected Mann-Kendall and zero-variance degenerate inputs", () => {
		expect(mannKendallTest([10, 10, 10, 10, 10, 10]).z).toBe(0);
		expect(mannKendallTest([1, 2, 3]).z).toBe(0);
		expect(theilSenSlopeBytesPerSec([{ timestampMs: 10, bytes: 100, liveHandles: 0 }])).toBe(0);
		expect(countDistinctRisingSteps([10, 10, 50, 50, 50], 5)).toBe(1);
		expect(extractTroughs([]).length).toBe(0);
	});

	it("never reports confirmed_leak on non-increasing bounded sequences (200 fast-check runs)", () => {
		fc.assert(
			fc.property(
				fc.array(fc.double({ min: 0, max: 500, noNaN: true }), { minLength: 20, maxLength: 45 }),
				(vals) => {
					const sortedDesc = [...vals].sort((a, b) => b - a);
					const res = runTrace(
						sortedDesc.map((v, k) => ({ timestampMs: k * DT, bytes: v * MiB, liveHandles: 2 })),
					);
					expect(res.severity).toBe("healthy");
					expect(Number.isFinite(res.slopeBytesPerSec)).toBe(true);
					expect(Number.isFinite(res.mannKendallZ)).toBe(true);
				},
			),
			{ numRuns: 200 },
		);
	});

	it("resists long-period sawtooth, single spikes, and flat step plateaus; catches sub-1MiB/bucket leaks", () => {
		const dSaw15 = new MemoryLeakDetector();
		let saw15Hits = 0;
		for (let k = 0; k < 60; k++) {
			const res = dSaw15.observe({ timestampMs: k * DT, bytes: (100 + (k % 15) * 3) * MiB, liveHandles: 2 });
			if (res.severity === "confirmed_leak") saw15Hits += 1;
		}
		expect(saw15Hits).toBe(0);

		const dSaw30 = new MemoryLeakDetector();
		let saw30SteadyHits = 0;
		for (let k = 0; k < 60; k++) {
			const res = dSaw30.observe({ timestampMs: k * DT, bytes: (100 + (k % 30) * 3) * MiB, liveHandles: 2 });
			if (k >= 34 && res.severity === "confirmed_leak") saw30SteadyHits += 1;
		}
		expect(saw30SteadyHits).toBe(0);

		const dSpike = new MemoryLeakDetector();
		let spikeHits = 0;
		for (let k = 0; k < 22; k++) {
			const base = 100 + Math.floor(k / 5) * 0.45;
			const bytes = (k >= 20 ? 150 : base) * MiB;
			if (dSpike.observe({ timestampMs: k * DT, bytes, liveHandles: 2 }).severity === "confirmed_leak")
				spikeHits += 1;
		}
		expect(spikeHits).toBe(0);

		const dPlat = new MemoryLeakDetector();
		let lastPh = 0;
		for (let k = 0; k < 200; k++) {
			lastPh = dPlat.observe({
				timestampMs: k * DT,
				bytes: (k < 25 ? 100 : 160) * MiB,
				liveHandles: 2,
			}).pageHinkleyScore;
		}
		expect(lastPh).toBeLessThan(20 * MiB);

		const dSub = new MemoryLeakDetector();
		let subRes = dSub.latest();
		for (let k = 0; k < 40; k++) {
			subRes = dSub.observe({ timestampMs: k * 1_000, bytes: 100 * MiB + k * 188_744, liveHandles: 2 });
		}
		expect(subRes.severity).toBe("confirmed_leak");
	});
});
