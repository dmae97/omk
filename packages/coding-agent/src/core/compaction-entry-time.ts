/**
 * Where a compaction sits on its branch, in entry order and in time. Structural types only: this
 * module must not import session-manager.ts, which imports it.
 */

/**
 * Largest backward wall-clock step a compaction timestamp absorbs. Hypervisor resyncs (observed on
 * WSL2: ~6.8s) can stamp a compaction earlier than the messages it covers; a message further ahead
 * than this is treated as a bad clock, not a step, and does not pull the compaction into the future.
 */
const MAX_COMPACTION_CLOCK_STEP_MS = 60_000;

interface BranchEntryLike {
	readonly type: string;
	readonly message?: { readonly timestamp?: number; readonly usage?: unknown };
}

/** Session order is authoritative; wall-clock epochs can overlap on either side of a compaction. */
export interface CompactionUsageBoundary {
	readonly id: string;
	readonly timestamp: string;
	/** Whether the compaction already accounts for this message. */
	readonly covers: (message: object) => boolean;
}

/**
 * Context reconstruction reuses entry.message objects, including when a session is reopened. A context
 * handler may pass on copies of them, so provider usage is also recognized by what it says.
 */
export function getCompactionUsageBoundary(
	branch: readonly (BranchEntryLike & { readonly id: string; readonly timestamp: string })[],
): CompactionUsageBoundary | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "compaction") continue;
		const compacted = new Set<NonNullable<BranchEntryLike["message"]>>();
		for (let j = 0; j < i; j++) {
			const before = branch[j];
			if (before.type === "message" && before.message) compacted.add(before.message);
		}
		const covers = (message: NonNullable<BranchEntryLike["message"]>): boolean =>
			compacted.has(message) || [...compacted].some((before) => isCopyOfUsage(message, before));
		return { id: entry.id, timestamp: entry.timestamp, covers };
	}
	return undefined;
}

function isCopyOfUsage(
	message: NonNullable<BranchEntryLike["message"]>,
	original: NonNullable<BranchEntryLike["message"]>,
): boolean {
	return (
		message.usage !== undefined &&
		message.timestamp === original.timestamp &&
		JSON.stringify(message.usage) === JSON.stringify(original.usage)
	);
}

export function getLatestCompactionEntry<E extends { readonly type: string }>(
	entries: readonly E[],
): Extract<E, { type: "compaction" }> | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i].type === "compaction") {
			return entries[i] as Extract<E, { type: "compaction" }>;
		}
	}
	return null;
}

/**
 * Timestamp for a compaction appended after `branch`. Keep it after covered messages for display
 * and legacy timestamp-only callers. Runtime usage and gates use branch order so messages written
 * while the clock recovers are still fresh.
 */
export function compactionTimestamp(nowMs: number, branch: readonly BranchEntryLike[]): string {
	let latest = Number.NEGATIVE_INFINITY;
	for (const entry of branch) {
		const at = entry.type === "message" ? entry.message?.timestamp : undefined;
		if (at !== undefined && Number.isFinite(at)) latest = Math.max(latest, at);
	}
	// wall-clock: compares with persisted message timestamps, which are wall-clock epochs by design.
	const stepped = latest >= nowMs && latest - nowMs < MAX_COMPACTION_CLOCK_STEP_MS;
	return new Date(stepped ? latest + 1 : nowMs).toISOString();
}
