/** A child's row count in the previous frame, in render order. */
export interface ChildLineSnapshot {
	readonly child: object;
	readonly lines: number;
}

/** Frame buffers indexed by row that must drop the same rows as `previousLines`. */
export interface RangeEvictable {
	evictRange(start: number, count: number): void;
}

/** Return a copy of `arr` without `[start, start + count)`. */
export function spliceOut<T>(arr: readonly T[], start: number, count: number): T[] {
	if (count <= 0 || start >= arr.length) return arr.slice();
	const end = Math.min(arr.length, start + count);
	return [...arr.slice(0, Math.max(0, start)), ...arr.slice(end)];
}

type FrontEvicting = { takeEvictedFrontLines(): number };

function isFrontEvicting(child: object): child is FrontEvicting {
	return typeof (child as Partial<FrontEvicting>).takeEvictedFrontLines === "function";
}

/**
 * Children such as WindowedContainer drop settled rows from the front of their output
 * between frames. Drop the same rows from the previous frame so the line diff stays
 * aligned instead of seeing every row shift. Counters are always consumed; rows are
 * spliced only when `apply` is set and every dropped row sits above `viewportTop`
 * (anything else falls back to the caller's normal repaint path).
 */
export function evictFrontRows(
	snapshots: readonly ChildLineSnapshot[],
	previousLines: string[],
	viewportTop: number,
	buffers: readonly RangeEvictable[],
	apply: boolean,
): { previousLines: string[]; dropped: number } {
	const ranges: { start: number; count: number }[] = [];
	let offset = 0;
	for (const { child, lines } of snapshots) {
		const count = isFrontEvicting(child) ? Math.min(lines, child.takeEvictedFrontLines()) : 0;
		if (count > 0) ranges.push({ start: offset, count });
		offset += lines;
	}
	if (!apply || ranges.length === 0 || offset > previousLines.length) return { previousLines, dropped: 0 };
	if (ranges.some(({ start, count }) => start + count > viewportTop)) return { previousLines, dropped: 0 };
	let lines = previousLines;
	let dropped = 0;
	for (const { start, count } of ranges.reverse()) {
		lines = spliceOut(lines, start, count);
		for (const buffer of buffers) buffer.evictRange(start, count);
		dropped += count;
	}
	return { previousLines: lines, dropped };
}

/** Concatenate child output and record each child's row count for `evictFrontRows` on the next frame. */
export function renderWithSnapshots(
	children: readonly { render(width: number): string[] }[],
	width: number,
): { lines: string[]; snapshots: ChildLineSnapshot[] } {
	const parts: string[][] = [];
	const snapshots: ChildLineSnapshot[] = [];
	for (const child of children) {
		const lines = child.render(width);
		parts.push(lines);
		snapshots.push({ child, lines: lines.length });
	}
	return { lines: parts.length < 8192 ? ([] as string[]).concat(...parts) : parts.flat(), snapshots };
}
