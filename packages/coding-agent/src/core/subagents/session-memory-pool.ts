/**
 * Bounded session memory pool for native subagents.
 *
 * Eliminates async `createSession` vs `dispose` zombie races, dropped
 * `subscribe(...)` handles, unbounded idle `AgentSession` residency, and
 * unguarded teardown throws while capping checkpoints and handoff size.
 */

import type {
	HibernatedSubagentCheckpoint,
	PooledLiveSession,
	SubagentSessionPoolOptions,
	SubagentSessionPoolStats,
} from "./types.ts";

export type { HibernatedSubagentCheckpoint, PooledLiveSession, SubagentSessionPoolOptions, SubagentSessionPoolStats };

export const DEFAULT_MAX_RESIDENT_SESSIONS = 3;
export const DEFAULT_IDLE_TTL_MS = 120_000;
export const DEFAULT_MAX_CHECKPOINTS = 64;
export const DEFAULT_MAX_DISPOSED_TOMBSTONES = 128;
export const DEFAULT_MAX_SUMMARY_CHARS = 2_000;
export const DEFAULT_MAX_HANDOFF_CHARS = 12_000;

function evictOldest<K>(c: Map<K, unknown> | Set<K>, max: number): void {
	while (c.size > max) {
		const oldest = c.keys().next().value;
		if (oldest === undefined) break;
		c.delete(oldest);
	}
}

function clampInt(raw: number | undefined, fallback: number, min = 0): number {
	return raw === undefined || !Number.isFinite(raw) ? fallback : Math.max(min, Math.floor(raw));
}

/** Bound subagent return text with head+tail preservation; output length is always `<= max(64, maxChars)`. */
export function formatBoundedSubagentHandoff(text: string, maxChars: number = DEFAULT_MAX_HANDOFF_CHARS): string {
	const limit = clampInt(maxChars, DEFAULT_MAX_HANDOFF_CHARS, 64);
	if (text.length <= limit) return text;
	const reserve = 80;
	if (limit <= reserve + 32) return text.slice(0, limit);
	const body = limit - reserve;
	const head = Math.floor(body * 0.65);
	const tail = body - head;
	const marker = `\n\n[... truncated ${text.length - head - tail} chars from subagent handoff ...]\n\n`;
	return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`.slice(0, limit);
}

/** Fixed-cap subagent session pool with refcounted residency and serialized teardowns. */
export class SubagentSessionMemoryPool<TSession> {
	private readonly maxResident: number;
	private readonly idleTtlMs: number;
	private readonly maxCheckpoints: number;
	private readonly maxTombstones: number;
	private readonly maxSummaryChars: number;
	private readonly now: () => number;

	private readonly live = new Map<string, PooledLiveSession<TSession>>();
	private readonly inflight = new Map<string, Promise<PooledLiveSession<TSession>>>();
	private readonly tearingDown = new Map<string, Promise<void>>();
	private readonly checkpoints = new Map<string, HibernatedSubagentCheckpoint>();
	private readonly disposed = new Set<string>();
	private readonly teardownPromises = new WeakMap<PooledLiveSession<TSession>, Promise<void>>();
	private totalEvictions = 0;
	private totalZombiePrevented = 0;

	constructor(options: SubagentSessionPoolOptions = {}) {
		this.maxResident = clampInt(options.maxResidentSessions, DEFAULT_MAX_RESIDENT_SESSIONS, 0);
		this.idleTtlMs = clampInt(options.idleTtlMs, DEFAULT_IDLE_TTL_MS, 0);
		this.maxCheckpoints = clampInt(options.maxCheckpoints, DEFAULT_MAX_CHECKPOINTS, 0);
		this.maxTombstones = clampInt(options.maxDisposedTombstones, DEFAULT_MAX_DISPOSED_TOMBSTONES, 1);
		this.maxSummaryChars = clampInt(options.maxSummaryChars, DEFAULT_MAX_SUMMARY_CHARS, 64);
		this.now = options.now ?? Date.now;
	}

	private teardownLive(entry: PooledLiveSession<TSession>): Promise<void> {
		const existing = this.teardownPromises.get(entry);
		if (existing) return existing;
		const task = (async () => {
			try {
				entry.unsubscribe();
			} catch {}
			await entry.abort().catch(() => {});
			try {
				entry.dispose();
			} catch {}
		})();
		this.teardownPromises.set(entry, task);
		this.tearingDown.set(entry.id, task);
		void task.finally(() => {
			if (this.tearingDown.get(entry.id) === task) this.tearingDown.delete(entry.id);
		});
		return task;
	}

	private touchLive(entry: PooledLiveSession<TSession>): void {
		entry.lastActiveAt = this.now();
		this.live.delete(entry.id);
		this.live.set(entry.id, entry);
	}

	isDisposed(id: string): boolean {
		return this.disposed.has(id);
	}

	getCheckpoint(id: string): HibernatedSubagentCheckpoint | undefined {
		return this.checkpoints.get(id);
	}

	private assertOpen(id: string, signal?: AbortSignal): void {
		if (signal?.aborted) throw new Error("Subagent turn aborted");
		if (this.disposed.has(id)) throw new Error(`Subagent '${id}' has been disposed`);
	}

	private claim(entry: PooledLiveSession<TSession>): PooledLiveSession<TSession> {
		entry.activeCount += 1;
		entry.reused = true;
		this.touchLive(entry);
		return entry;
	}

	async acquire(
		id: string,
		factory: (checkpoint: HibernatedSubagentCheckpoint | undefined) => Promise<PooledLiveSession<TSession>>,
		signal?: AbortSignal,
	): Promise<PooledLiveSession<TSession>> {
		this.assertOpen(id, signal);
		const priorTeardown = this.tearingDown.get(id);
		if (priorTeardown) {
			await priorTeardown;
			this.assertOpen(id, signal);
		}

		const existing = this.live.get(id);
		if (existing && !this.teardownPromises.has(existing)) return this.claim(existing);

		const pending = this.inflight.get(id);
		if (pending) {
			const entry = await pending;
			if (signal?.aborted) throw new Error("Subagent turn aborted");
			if (this.disposed.has(id) || this.teardownPromises.has(entry) || !this.live.has(id)) {
				throw new Error(`Subagent '${id}' was disposed during startup`);
			}
			return this.claim(entry);
		}

		const promise = factory(this.checkpoints.get(id));
		this.inflight.set(id, promise);
		let created: PooledLiveSession<TSession>;
		try {
			created = await promise;
		} finally {
			if (this.inflight.get(id) === promise) this.inflight.delete(id);
		}

		if (this.disposed.has(id) || signal?.aborted) {
			if (!this.teardownPromises.has(created)) this.totalZombiePrevented += 1;
			await this.teardownLive(created);
			throw new Error(signal?.aborted ? "Subagent turn aborted" : `Subagent '${id}' was disposed during startup`);
		}

		created.activeCount = 1;
		created.reused = false;
		created.lastActiveAt = this.now();
		this.checkpoints.delete(id);
		this.live.set(id, created);
		return created;
	}

	async release(id: string, ranTurn = true): Promise<void> {
		const entry = this.live.get(id);
		if (entry) {
			entry.activeCount = Math.max(0, entry.activeCount - 1);
			if (ranTurn) entry.turns += 1;
			this.touchLive(entry);
		}
		await this.evictIdle(false);
	}

	async evictIdle(forceAll = false): Promise<number> {
		const nowMs = this.now();
		const toEvict: PooledLiveSession<TSession>[] = [];
		for (const entry of this.live.values()) {
			if (entry.activeCount > 0) continue;
			const expired = this.idleTtlMs > 0 && nowMs - entry.lastActiveAt >= this.idleTtlMs;
			if (forceAll || expired) toEvict.push(entry);
		}
		let evicted = 0;
		for (const entry of toEvict) if (await this.hibernateEntry(entry, nowMs)) evicted += 1;
		if (!forceAll && this.live.size > this.maxResident) {
			for (const entry of [...this.live.values()]) {
				if (this.live.size <= this.maxResident) break;
				if (entry.activeCount === 0 && (await this.hibernateEntry(entry, nowMs))) evicted += 1;
			}
		}
		return evicted;
	}

	private async hibernateEntry(entry: PooledLiveSession<TSession>, nowMs: number): Promise<boolean> {
		if (!this.live.has(entry.id) || entry.activeCount > 0) return false;
		this.live.delete(entry.id);
		try {
			if (this.maxCheckpoints > 0) {
				const stopped = entry.getGuardStop?.();
				const checkpoint: HibernatedSubagentCheckpoint = {
					summary: formatBoundedSubagentHandoff(entry.extractSummary(), this.maxSummaryChars),
					turns: entry.turns,
					loopGuardSnapshot: entry.snapshotGuard(),
					...(stopped ? { stopped } : {}),
					...(entry.modelLabel ? { resolvedModel: entry.modelLabel } : {}),
					hibernatedAt: nowMs,
				};
				this.checkpoints.delete(entry.id);
				this.checkpoints.set(entry.id, checkpoint);
				evictOldest(this.checkpoints, this.maxCheckpoints);
			}
		} finally {
			this.totalEvictions += 1;
			await this.teardownLive(entry);
		}
		return true;
	}

	async dispose(id: string): Promise<void> {
		this.disposed.delete(id);
		this.disposed.add(id);
		evictOldest(this.disposed, this.maxTombstones);
		this.checkpoints.delete(id);

		const existing = this.live.get(id);
		if (existing) {
			this.live.delete(id);
			await this.teardownLive(existing);
		}
		const pending = this.inflight.get(id);
		if (pending) {
			const created = await pending.catch(() => undefined);
			if (created) {
				if (!this.teardownPromises.has(created)) this.totalZombiePrevented += 1;
				await this.teardownLive(created);
			}
		}
		const activeTeardown = this.tearingDown.get(id);
		if (activeTeardown) await activeTeardown;
	}

	stats(): SubagentSessionPoolStats {
		let busyCount = 0;
		for (const e of this.live.values()) if (e.activeCount > 0) busyCount += 1;
		return {
			liveCount: this.live.size,
			inflightCount: this.inflight.size,
			busyCount,
			hibernatedCount: this.checkpoints.size,
			disposedTombstones: this.disposed.size,
			totalEvictions: this.totalEvictions,
			totalZombiePrevented: this.totalZombiePrevented,
		};
	}
}
