import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	formatBoundedSubagentHandoff,
	type HibernatedSubagentCheckpoint,
	type PooledLiveSession,
	SubagentManager,
	SubagentSessionMemoryPool,
} from "../src/core/subagents/index.ts";

function makeEntry(
	id: string,
	checkpoint: HibernatedSubagentCheckpoint | undefined,
	counters: { unsubscribed: number; aborted: number; disposed: number },
	summary = `summary:${id}`,
): PooledLiveSession<{ id: string }> {
	const priorTurns = checkpoint?.loopGuardSnapshot.usage.turns ?? 0;
	const priorTokens = checkpoint?.loopGuardSnapshot.usage.billedTokens ?? 0;
	return {
		id,
		session: { id },
		unsubscribe: () => {
			counters.unsubscribed += 1;
		},
		snapshotGuard: () => ({
			caps: { maxTurns: 10, maxBilledTokens: 10_000 },
			usage: { turns: priorTurns + 1, billedTokens: priorTokens + 250, elapsedMs: 12 },
		}),
		extractSummary: () => summary,
		abort: async () => {
			counters.aborted += 1;
		},
		dispose: () => {
			counters.disposed += 1;
		},
		modelLabel: "test/model",
		turns: checkpoint?.turns ?? 0,
		lastActiveAt: 0,
		activeCount: 0,
	};
}

describe("SubagentSessionMemoryPool (Cycle 1)", () => {
	it("prevents zombie sessions when dispose races an in-flight factory (single teardown)", async () => {
		const counters = { unsubscribed: 0, aborted: 0, disposed: 0 };
		const pool = new SubagentSessionMemoryPool<{ id: string }>({ maxResidentSessions: 3 });
		let resolveFactory!: (entry: PooledLiveSession<{ id: string }>) => void;

		const acquirePromise = pool.acquire(
			"race-1",
			() =>
				new Promise((resolve) => {
					resolveFactory = resolve;
				}),
		);
		const disposePromise = pool.dispose("race-1");
		resolveFactory(makeEntry("race-1", undefined, counters));

		await expect(acquirePromise).rejects.toThrow(/disposed during startup/);
		await disposePromise;
		expect(counters).toEqual({ unsubscribed: 1, aborted: 1, disposed: 1 });
		expect(pool.stats()).toMatchObject({
			liveCount: 0,
			inflightCount: 0,
			totalZombiePrevented: 1,
		});
	});

	it("hibernates LRU idle workers and preserves LoopGuardSnapshot usage on resume", async () => {
		let now = 100;
		const counters = { unsubscribed: 0, aborted: 0, disposed: 0 };
		const seenCheckpoints = new Map<string, HibernatedSubagentCheckpoint | undefined>();
		const pool = new SubagentSessionMemoryPool<{ id: string }>({
			maxResidentSessions: 2,
			idleTtlMs: 1_000,
			now: () => now,
		});

		for (const id of ["w1", "w2", "w3"]) {
			await pool.acquire(id, async (ckpt) => {
				seenCheckpoints.set(id, ckpt);
				return makeEntry(id, ckpt, counters, `long-summary-${id}-${"A".repeat(4_000)}`);
			});
			await pool.release(id);
			now += 50;
		}

		expect(pool.stats().liveCount).toBe(2);
		expect(pool.stats().hibernatedCount).toBe(1);
		expect(counters.unsubscribed).toBe(1);
		expect(counters.disposed).toBe(1);

		const saved = pool.getCheckpoint("w1");
		expect(saved).toBeDefined();
		expect(saved?.turns).toBe(1);
		expect(saved?.loopGuardSnapshot.usage.turns).toBe(1);
		expect(saved?.summary.length).toBeLessThanOrEqual(2_000);

		await pool.acquire("w1", async (ckpt) => {
			seenCheckpoints.set("w1-resume", ckpt);
			return makeEntry("w1", ckpt, counters);
		});
		await pool.release("w1");
		const resumed = seenCheckpoints.get("w1-resume");
		expect(resumed?.loopGuardSnapshot.usage.billedTokens).toBe(250);
		expect(resumed?.turns).toBe(1);
	});

	it("evicts TTL-expired idle workers and enforces tombstone bounds", async () => {
		let now = 0;
		const counters = { unsubscribed: 0, aborted: 0, disposed: 0 };
		const pool = new SubagentSessionMemoryPool<{ id: string }>({
			maxResidentSessions: 5,
			idleTtlMs: 500,
			maxDisposedTombstones: 3,
			now: () => now,
		});
		await pool.acquire("ttl-1", async (ckpt) => makeEntry("ttl-1", ckpt, counters));
		await pool.release("ttl-1");
		now = 600;
		expect(await pool.evictIdle(false)).toBe(1);
		expect(pool.stats().liveCount).toBe(0);

		for (const id of ["d1", "d2", "d3", "d4", "d5"]) await pool.dispose(id);
		expect(pool.stats().disposedTombstones).toBe(3);
		expect(pool.isDisposed("d1")).toBe(false);
		expect(pool.isDisposed("d5")).toBe(true);
	});

	it("bounds SubagentManager killed history and per-worker queue without losing killed guard", async () => {
		const settledCalls: number[] = [];
		const mgr = new SubagentManager({
			cwd: "/repo",
			maxKilledHistory: 5,
			maxQueueLength: 2,
			runner: {
				async runTurn(req) {
					return { text: `ok:${req.prompt}` };
				},
				async disposeInstance() {},
			},
			onSettled: (stats) => {
				settledCalls.push(stats.liveInstances);
			},
		});
		mgr.define({ name: "fat", description: "fat", systemPrompt: "X".repeat(8192) });
		let firstId = "";
		let lastId = "";
		for (let i = 0; i < 40; i++) {
			const snap = await mgr.invoke({ typeName: "fat", role: `w-${i}`, prompt: `p-${i}` });
			if (i === 0) firstId = snap.id;
			lastId = snap.id;
			await mgr.waitForIdle(snap.id);
			await mgr.kill([snap.id]);
		}
		expect(mgr.memoryStats()).toMatchObject({ liveInstances: 0, activeInstances: 0, killedHistory: 5 });
		expect(mgr.get(firstId)).toBeUndefined();
		expect(mgr.get(lastId)?.state).toBe("killed");
		expect(() => mgr.sendMessage(lastId, "nope")).toThrow(/killed/);
		expect(settledCalls.length).toBe(40);

		const resolvers: Array<() => void> = [];
		const slowMgr = new SubagentManager({
			cwd: "/repo",
			maxQueueLength: 2,
			runner: {
				async runTurn() {
					await new Promise<void>((r) => {
						resolvers.push(r);
					});
					return { text: "done" };
				},
			},
		});
		const w = await slowMgr.invoke({ typeName: "research", role: "q", prompt: "0" });
		slowMgr.sendMessage(w.id, "1");
		slowMgr.sendMessage(w.id, "2");
		expect(() => slowMgr.sendMessage(w.id, "3")).toThrow(/queue limit/);
		const waitPromise = slowMgr.waitForIdle(w.id);
		for (let i = 0; i < 3; i++) {
			while (resolvers.length === 0) await new Promise((r) => setTimeout(r, 2));
			resolvers.shift()!();
		}
		await waitPromise;
		await slowMgr.killAll();
	});

	it("preserves head and tail in formatBoundedSubagentHandoff and handles degenerate limits", () => {
		const input = `HEAD_${"m".repeat(5_000)}_TAIL`;
		const out = formatBoundedSubagentHandoff(input, 500);
		expect(out.length).toBeLessThanOrEqual(500);
		expect(out.startsWith("HEAD_")).toBe(true);
		expect(out.endsWith("_TAIL")).toBe(true);
		expect(out).toContain("truncated");
		expect(formatBoundedSubagentHandoff("short", Number.NaN)).toBe("short");
		expect(formatBoundedSubagentHandoff("a".repeat(200), -50).length).toBeLessThanOrEqual(64);
	});

	it("handles abort-vs-inflight race, concurrent refcount, tearingDown serialization, and throwing extractSummary", async () => {
		// #3 Abort-vs-inflight race
		const c3 = { unsubscribed: 0, aborted: 0, disposed: 0 };
		const p3 = new SubagentSessionMemoryPool<{ id: string }>({ maxResidentSessions: 2 });
		let resolve3!: (e: PooledLiveSession<{ id: string }>) => void;
		const acA = new AbortController();
		const rA = p3.acquire(
			"x",
			() =>
				new Promise((r) => {
					resolve3 = r;
				}),
			acA.signal,
		);
		const rB = p3.acquire("x", async () => makeEntry("x", undefined, c3));
		acA.abort();
		resolve3(makeEntry("x", undefined, c3));
		const [resA, resB] = await Promise.allSettled([rA, rB]);
		expect(resA.status).toBe("rejected");
		expect(resB.status).toBe("rejected");
		expect(p3.stats().liveCount).toBe(0);
		expect(c3).toEqual({ unsubscribed: 1, aborted: 1, disposed: 1 });

		// #4 Refcounted activeCount prevents premature eviction while concurrent caller is mid-turn
		const c4 = { unsubscribed: 0, aborted: 0, disposed: 0 };
		const p4 = new SubagentSessionMemoryPool<{ id: string }>({ maxResidentSessions: 0 });
		await p4.acquire("y", async (ckpt) => makeEntry("y", ckpt, c4));
		await p4.acquire("y", async (ckpt) => makeEntry("y", ckpt, c4));
		await p4.release("y");
		expect(c4.disposed).toBe(0);
		expect(p4.stats().liveCount).toBe(1);
		await p4.release("y");
		expect(c4.disposed).toBe(1);
		expect(p4.stats().liveCount).toBe(0);

		// #6 Throwing extractSummary still tears down session cleanly
		const c6 = { unsubscribed: 0, aborted: 0, disposed: 0 };
		const p6 = new SubagentSessionMemoryPool<{ id: string }>({ maxResidentSessions: 0 });
		await p6.acquire("z", async (ckpt) => ({
			...makeEntry("z", ckpt, c6),
			extractSummary: () => {
				throw new Error("summary boom");
			},
		}));
		await expect(p6.release("z")).rejects.toThrow("summary boom");
		expect(c6).toEqual({ unsubscribed: 1, aborted: 1, disposed: 1 });
		expect(p6.stats().liveCount).toBe(0);

		// #5 acquire/dispose serialize behind in-flight teardown during eviction
		const events: string[] = [];
		let finishAbort!: () => void;
		const p5 = new SubagentSessionMemoryPool<{ id: string }>({ maxResidentSessions: 0 });
		await p5.acquire("t5", async (ckpt) => ({
			...makeEntry("t5", ckpt, { unsubscribed: 0, aborted: 0, disposed: 0 }),
			abort: () =>
				new Promise<void>((r) => {
					events.push("abort_start");
					finishAbort = () => {
						events.push("abort_end");
						r();
					};
				}),
			dispose: () => {
				events.push("disposed");
			},
		}));
		const releaseP5 = p5.release("t5");
		await new Promise((r) => setTimeout(r, 5));
		const acq5 = p5.acquire("t5", async (ckpt) => {
			events.push("reacquired");
			return makeEntry("t5", ckpt, { unsubscribed: 0, aborted: 0, disposed: 0 });
		});
		await new Promise((r) => setTimeout(r, 5));
		expect(events).toEqual(["abort_start"]);
		finishAbort();
		await releaseP5;
		await acq5;
		expect(events).toEqual(["abort_start", "abort_end", "disposed", "reacquired"]);
		await p5.release("t5");
	});

	it("satisfies bounded residency and zero-zombie property under randomized operations", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						op: fc.constantFrom("acquire_release", "dispose", "evict"),
						worker: fc.integer({ min: 0, max: 7 }),
					}),
					{ minLength: 10, maxLength: 50 },
				),
				async (ops) => {
					const counters = { unsubscribed: 0, aborted: 0, disposed: 0 };
					let spawned = 0;
					const pool = new SubagentSessionMemoryPool<{ id: string }>({
						maxResidentSessions: 2,
						maxCheckpoints: 4,
						maxDisposedTombstones: 4,
					});
					for (const step of ops) {
						const id = `w${step.worker}`;
						if (step.op === "acquire_release") {
							try {
								await pool.acquire(id, async (ckpt) => {
									spawned += 1;
									return makeEntry(id, ckpt, counters);
								});
								await pool.release(id);
							} catch {
								// Expected if already disposed
							}
						} else if (step.op === "dispose") {
							await pool.dispose(id);
						} else {
							await pool.evictIdle(true);
						}
						const st = pool.stats();
						expect(st.liveCount).toBeLessThanOrEqual(2);
						expect(st.hibernatedCount).toBeLessThanOrEqual(4);
						expect(st.disposedTombstones).toBeLessThanOrEqual(4);
					}
					await pool.evictIdle(true);
					expect(counters.disposed).toBe(spawned);
					expect(counters.unsubscribed).toBe(spawned);
				},
			),
			{ numRuns: 50 },
		);
	});
});
