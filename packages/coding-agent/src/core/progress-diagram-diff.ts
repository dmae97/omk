/**
 * Pure diffstat parsing and optimistic per-file delta tracking (pending, commit, rollback).
 */

export interface ProgressDiagramTheme {
	fg(
		color: "borderMuted" | "accent" | "warning" | "success" | "error" | "dim" | "muted" | "text",
		text: string,
	): string;
}

export type ProgressThemeColor = Parameters<ProgressDiagramTheme["fg"]>[0];

export function progressColorizer(uiTheme?: ProgressDiagramTheme): (color: ProgressThemeColor, text: string) => string {
	if (!uiTheme || process.env.NO_COLOR !== undefined) return (_color, text) => text;
	return (color, text) => uiTheme.fg(color, text);
}

export interface DiffHunkSummary {
	readonly line: number | null;
	readonly added: number;
	readonly removed: number;
}

export interface DiffStatSummary {
	readonly added: number;
	readonly removed: number;
	readonly hunks: readonly DiffHunkSummary[];
	readonly totalLines: number;
}

export interface FileDiffNode {
	readonly path: string;
	readonly added: number;
	readonly removed: number;
	readonly edits: number;
	readonly kind: "edit" | "write";
	readonly pending?: boolean;
	readonly pendingAdded?: number;
	readonly pendingRemoved?: number;
}

export function summarizeDiffText(diffText: string): DiffStatSummary {
	if (!diffText) return { added: 0, removed: 0, hunks: [], totalLines: 0 };
	const lines = diffText.split("\n");
	let added = 0;
	let removed = 0;
	const hunks: Array<{ line: number | null; added: number; removed: number }> = [];
	let current: { line: number | null; added: number; removed: number } | null = null;
	const flush = () => {
		if (current && (current.added > 0 || current.removed > 0)) hunks.push(current);
		current = null;
	};
	for (const raw of lines) {
		const unified = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (unified) {
			flush();
			current = { line: Number(unified[1]), added: 0, removed: 0 };
			continue;
		}
		if (/^\s+\.\.\.\s*$/.test(raw)) {
			flush();
			continue;
		}
		if (raw.startsWith("+++") || raw.startsWith("---")) continue;
		const parsed = raw.match(/^([+-])\s*(\d*)\s?/);
		if (!parsed) continue;
		const lineNum = parsed[2] ? Number(parsed[2]) : null;
		if (!current) current = { line: lineNum, added: 0, removed: 0 };
		else if (current.line === null && lineNum !== null) current.line = lineNum;
		if (parsed[1] === "+") {
			added += 1;
			current.added += 1;
		} else {
			removed += 1;
			current.removed += 1;
		}
	}
	flush();
	return { added, removed, hunks, totalLines: lines.length };
}

function countTextLines(value: unknown): number {
	return typeof value === "string" && value.length > 0 ? value.split("\n").length : 0;
}

export function estimateOptimisticDelta(
	base: string,
	input?: Record<string, unknown>,
): { added: number; removed: number } {
	if (!input) return { added: 1, removed: 0 };
	if (base === "write" || base === "write_file")
		return { added: Math.max(1, countTextLines(input.content)), removed: 0 };
	if (Array.isArray(input.edits)) {
		let added = 0;
		let removed = 0;
		for (const item of input.edits) {
			if (item && typeof item === "object") {
				const rec = item as Record<string, unknown>;
				added += countTextLines(rec.newText);
				removed += countTextLines(rec.oldText);
			}
		}
		return added > 0 || removed > 0 ? { added, removed } : { added: 1, removed: 0 };
	}
	const added = countTextLines(input.newText);
	const removed = countTextLines(input.oldText);
	return added > 0 || removed > 0 ? { added, removed } : { added: 1, removed: 0 };
}

export interface OptimisticFileOp {
	readonly path: string;
	readonly added: number;
	readonly removed: number;
	readonly kind: "edit" | "write";
}

export function extractPatchFileOps(input?: Record<string, unknown>): OptimisticFileOp[] {
	const raw = input?.patch ?? input?.input ?? input?.diff;
	if (typeof raw !== "string" || !raw) return [];
	const ops: Array<{ path: string; added: number; removed: number; kind: "edit" | "write" }> = [];
	let cur: { path: string; added: number; removed: number; kind: "edit" | "write" } | null = null;
	for (const line of raw.split("\n")) {
		const hdr = line.match(/^\*\*\* (Update|Add|Delete) File:\s*(.+)$/);
		if (hdr) {
			const path = hdr[2]!.trim();
			if (path) {
				cur = { path, added: 0, removed: 0, kind: hdr[1] === "Add" ? "write" : "edit" };
				ops.push(cur);
			}
			continue;
		}
		if (!cur || line.startsWith("+++") || line.startsWith("---") || line.startsWith("*** ")) continue;
		if (line.startsWith("+")) cur.added += 1;
		else if (line.startsWith("-")) cur.removed += 1;
	}
	return ops.map((op) => (op.added > 0 || op.removed > 0 ? op : { ...op, added: 1 }));
}

export function extractOptimisticFileOps(
	base: string,
	target: string | undefined,
	input?: Record<string, unknown>,
): OptimisticFileOp[] {
	if (base === "apply_patch") {
		const patchOps = extractPatchFileOps(input);
		if (patchOps.length > 0) return patchOps;
	}
	if (!target) return [];
	const est = estimateOptimisticDelta(base, input);
	return [
		{
			path: target,
			added: est.added,
			removed: est.removed,
			kind: base === "write" || base === "write_file" ? "write" : "edit",
		},
	];
}

export function reconcileFileOps(
	files: readonly FileDiffNode[],
	ops: readonly OptimisticFileOp[],
	isError: boolean,
	diffText?: string,
	writeContent?: string,
): FileDiffNode[] {
	let out = [...files];
	if (isError) {
		for (const op of ops) out = rollbackPendingFile(out, op.path);
		return out;
	}
	const stat = ops.length === 1 && diffText ? summarizeDiffText(diffText) : undefined;
	const writeLines = ops.length === 1 && writeContent ? writeContent.split("\n").length : undefined;
	for (const op of ops)
		out = commitFile(out, op.path, stat?.added ?? writeLines ?? op.added, stat?.removed ?? op.removed, op.kind);
	return out;
}

export function markPendingFile(
	files: readonly FileDiffNode[],
	path: string,
	added: number,
	removed: number,
	kind: "edit" | "write",
): FileDiffNode[] {
	const idx = files.findIndex((f) => f.path === path);
	if (idx < 0) {
		return [
			...files,
			{ path, added: 0, removed: 0, edits: 0, kind, pending: true, pendingAdded: added, pendingRemoved: removed },
		];
	}
	const prev = files[idx]!;
	return [
		...files.slice(0, idx),
		...files.slice(idx + 1),
		{
			...prev,
			kind,
			pending: true,
			pendingAdded: added,
			pendingRemoved: removed,
		},
	];
}

export function commitFile(
	files: readonly FileDiffNode[],
	path: string,
	added: number,
	removed: number,
	kind: "edit" | "write",
): FileDiffNode[] {
	const idx = files.findIndex((f) => f.path === path);
	if (idx < 0) return [...files, { path, added, removed, edits: 1, kind }];
	const prev = files[idx]!;
	return [
		...files.slice(0, idx),
		...files.slice(idx + 1),
		{ path, added: prev.added + added, removed: prev.removed + removed, edits: prev.edits + 1, kind },
	];
}

export function rollbackPendingFile(files: readonly FileDiffNode[], path?: string): FileDiffNode[] {
	const out: FileDiffNode[] = [];
	for (const f of files) {
		if (!f.pending || (path !== undefined && f.path !== path)) {
			out.push(f);
			continue;
		}
		if (f.edits > 0) out.push({ path: f.path, added: f.added, removed: f.removed, edits: f.edits, kind: f.kind });
	}
	return out;
}

export function renderDiffBar(added: number, removed: number, cells = 6, uiTheme?: ProgressDiagramTheme): string {
	const fg = progressColorizer(uiTheme);
	const total = added + removed;
	if (total <= 0 || cells <= 0) return fg("dim", "░".repeat(Math.max(0, cells)));
	let addCells = Math.round((added / total) * cells);
	if (added > 0 && addCells === 0) addCells = 1;
	if (removed > 0 && addCells >= cells) addCells = Math.max(0, cells - 1);
	const remCells = Math.max(0, cells - addCells);
	return `${addCells > 0 ? fg("success", "▓".repeat(addCells)) : ""}${remCells > 0 ? fg("error", "▒".repeat(remCells)) : ""}`;
}

export function formatEditHeaderDiffStat(diffText: string, uiTheme?: ProgressDiagramTheme): string {
	const stat = summarizeDiffText(diffText);
	if (stat.added === 0 && stat.removed === 0) return "";
	const fg = progressColorizer(uiTheme);
	const hunks = stat.hunks.length > 0 ? ` ${fg("dim", `(${stat.hunks.length}h)`)}` : "";
	return `  ${fg("success", `+${stat.added}`)} ${fg("error", `-${stat.removed}`)} ${renderDiffBar(stat.added, stat.removed, 6, uiTheme)}${hunks}`;
}

export function shortProgressPath(path: string, cwd?: string, maxLen = 18): string {
	const clean = path.replace(/\\/g, "/");
	const normCwd = cwd ? cwd.replace(/\\/g, "/").replace(/\/$/, "") : "";
	const matchesCwd =
		normCwd &&
		(clean.startsWith(`${normCwd}/`) ||
			(/^[a-z]:\//i.test(normCwd) && clean.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)));
	const rel = matchesCwd ? clean.slice(normCwd.length + 1) : clean;
	return rel.length <= maxLen ? rel : `.../${rel.slice(-(maxLen - 4))}`;
}

export function formatProgressElapsed(startedAtMs: number, nowMs: number): string {
	if (startedAtMs <= 0 || nowMs < startedAtMs) return "0s";
	const sec = Math.floor((nowMs - startedAtMs) / 1000);
	return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
}
