import { stripTerminalSequences, truncateToWidth, visibleWidth } from "omk-tui";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type CopyPoint = Readonly<{
	line: number;
	col: number;
}>;

export type CopyRange = Readonly<{
	start: CopyPoint;
	end: CopyPoint;
}>;

export type SgrMouseEvent = Readonly<{
	button: number;
	col: number;
	row: number;
	release: boolean;
	motion: boolean;
}>;

export type DragScrollDirection = -1 | 0 | 1;

export type CopyViewportMetrics = Readonly<{
	totalRows: number;
	headerRows: number;
	footerRows: number;
	bodyRows: number;
	/** 1-based terminal screen row where the body viewport starts. */
	bodyTopRow1: number;
	/** 1-based terminal screen row where the body viewport ends (inclusive). */
	bodyBottomRow1: number;
}>;

export type BodyDragTarget = Readonly<{
	line: number;
	col: number;
	scrollDir: DragScrollDirection;
	scrollStep: number;
}>;

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(-?\d+);(-?\d+)([Mm])$/;

/** Parse an SGR 1006 mouse escape sequence (`ESC [ < btn ; col ; row M|m`). */
export function parseSgrMouseEvent(data: string): SgrMouseEvent | undefined {
	const match = SGR_MOUSE_RE.exec(data);
	if (!match) return undefined;
	const button = Number(match[1]);
	const col = Number(match[2]);
	const row = Number(match[3]);
	if (![button, col, row].every(Number.isFinite)) return undefined;
	return {
		button,
		col,
		row,
		release: match[4] === "m",
		motion: (button & 32) !== 0,
	};
}

/**
 * Partition `plainLine` into `(before, selected, after)` on grapheme boundaries so
 * selecting onto the trailing cell of a 2-column CJK/emoji character never drops or
 * duplicates graphemes.
 */
export function partitionLineByColumns(
	plainLine: string,
	startCol: number,
	endCol: number,
): { readonly before: string; readonly selected: string; readonly after: string } {
	const safeStart = Math.max(0, startCol);
	const safeEnd = Math.max(safeStart, endCol);
	let before = "";
	let selected = "";
	let after = "";
	let col = 0;
	for (const { segment } of GRAPHEME_SEGMENTER.segment(plainLine)) {
		const w = visibleWidth(segment);
		const segEnd = col + w;
		if (safeEnd === safeStart) {
			if (col < safeStart) before += segment;
			else after += segment;
		} else if (segEnd <= safeStart) {
			before += segment;
		} else if (col < safeEnd) {
			selected += segment;
		} else {
			after += segment;
		}
		col = segEnd;
	}
	return { before, selected, after };
}

/** Order two selection points so `start` always precedes or equals `end`. */
export function normalizeCopyRange(a: CopyPoint, b: CopyPoint): CopyRange {
	if (a.line < b.line || (a.line === b.line && a.col <= b.col)) {
		return { start: a, end: b };
	}
	return { start: b, end: a };
}

/**
 * Partition the terminal height into disjoint header, scrollable body, and footer bands
 * so the copy viewport fills the screen without overlapping or exposing the prompt editor.
 */
export function computeCopyViewport(termRows: number, headerRows = 2, footerRows = 2): CopyViewportMetrics {
	const totalRows = Math.max(4, Math.floor(Number.isFinite(termRows) ? termRows : 24));
	const safeHeader = Math.max(1, Math.min(headerRows, totalRows - 2));
	const safeFooter = Math.max(1, Math.min(footerRows, totalRows - safeHeader - 1));
	const bodyRows = Math.max(1, totalRows - safeHeader - safeFooter);
	const bodyTopRow1 = safeHeader + 1;
	const bodyBottomRow1 = bodyTopRow1 + bodyRows - 1;
	return {
		totalRows,
		headerRows: safeHeader,
		footerRows: safeFooter,
		bodyRows,
		bodyTopRow1,
		bodyBottomRow1,
	};
}

export function clampScrollOffset(scrollOffset: number, lineCount: number, bodyRows: number): number {
	const maxOffset = Math.max(0, lineCount - Math.max(1, bodyRows));
	return Math.max(0, Math.min(maxOffset, Math.floor(scrollOffset)));
}

/**
 * Map a 1-based terminal mouse coordinate into the transcript body coordinate space.
 * Dragging at or below the bottom body edge (including into footer/prompt rows) clamps the
 * target to the body and requests downward auto-scrolling; dragging above requests upward scrolling.
 */
export function mapMouseToBodyDrag(
	col1Based: number,
	row1Based: number,
	viewport: CopyViewportMetrics,
	scrollOffset: number,
	plainLines: readonly string[],
	isDragMotion: boolean,
): BodyDragTarget {
	const lineCount = plainLines.length;
	if (lineCount === 0) {
		return { line: 0, col: 0, scrollDir: 0, scrollStep: 0 };
	}
	const clampedScroll = clampScrollOffset(scrollOffset, lineCount, viewport.bodyRows);
	const maxVisibleLine = Math.min(lineCount - 1, clampedScroll + viewport.bodyRows - 1);
	const col0 = Math.max(0, col1Based - 1);

	if (row1Based < viewport.bodyTopRow1) {
		const step = Math.min(4, Math.max(1, viewport.bodyTopRow1 - row1Based));
		const targetLine = clampedScroll;
		return {
			line: targetLine,
			col: 0,
			scrollDir: clampedScroll > 0 ? -1 : 0,
			scrollStep: clampedScroll > 0 ? step : 0,
		};
	}

	if (row1Based > viewport.bodyBottomRow1) {
		const step = Math.min(4, Math.max(1, row1Based - viewport.bodyBottomRow1));
		const lineWidth = visibleWidth(plainLines[maxVisibleLine] ?? "");
		const canScrollDown = clampedScroll + viewport.bodyRows < lineCount;
		return {
			line: maxVisibleLine,
			col: lineWidth,
			scrollDir: canScrollDown ? 1 : 0,
			scrollStep: canScrollDown ? step : 0,
		};
	}

	const visibleIndex = row1Based - viewport.bodyTopRow1;
	const line = Math.min(lineCount - 1, clampedScroll + visibleIndex);
	const lineWidth = visibleWidth(plainLines[line] ?? "");
	const col = Math.min(col0, lineWidth);

	if (isDragMotion) {
		if (row1Based === viewport.bodyBottomRow1 && clampedScroll + viewport.bodyRows < lineCount) {
			return { line, col, scrollDir: 1, scrollStep: 1 };
		}
		if (row1Based === viewport.bodyTopRow1 && clampedScroll > 0) {
			return { line, col, scrollDir: -1, scrollStep: 1 };
		}
	}

	return { line, col, scrollDir: 0, scrollStep: 0 };
}

/** Extract clean, ANSI-free text from `plainLines` across `range` using visible display columns. */
export function extractSelectedText(plainLines: readonly string[], range: CopyRange): string {
	if (plainLines.length === 0) return "";
	const norm = normalizeCopyRange(range.start, range.end);
	const startLine = Math.max(0, Math.min(plainLines.length - 1, norm.start.line));
	const endLine = Math.max(startLine, Math.min(plainLines.length - 1, norm.end.line));

	if (startLine === endLine) {
		const line = plainLines[startLine] ?? "";
		const startCol = Math.max(0, norm.start.col);
		const endCol = Math.max(startCol, norm.end.col);
		if (endCol === startCol) return "";
		return partitionLineByColumns(line, startCol, endCol).selected;
	}

	const out: string[] = [];
	for (let i = startLine; i <= endLine; i++) {
		const line = plainLines[i] ?? "";
		const width = visibleWidth(line);
		if (i === startLine) {
			const startCol = Math.max(0, Math.min(norm.start.col, width));
			out.push(partitionLineByColumns(line, startCol, width).selected.trimEnd());
		} else if (i === endLine) {
			const endCol = Math.max(0, Math.min(norm.end.col, width));
			out.push(partitionLineByColumns(line, 0, endCol).selected.trimEnd());
		} else {
			out.push(line.trimEnd());
		}
	}
	return out.join("\n");
}

/** Normalize raw rendered transcript lines into selectable plain text without trailing spaces. */
export function toPlainTranscriptLines(rawLines: readonly string[]): string[] {
	return rawLines.map((line) => stripTerminalSequences(line).trimEnd());
}

/** Pad or clip a line to exact terminal `width` so underlying prompt/sidebar cells cannot bleed through. */
export function fillOpaqueRow(line: string, width: number): string {
	const safeWidth = Math.max(1, Math.floor(width));
	const clipped = visibleWidth(line) > safeWidth ? truncateToWidth(line, safeWidth, "") : line;
	const pad = Math.max(0, safeWidth - visibleWidth(clipped));
	return `${clipped}\x1b[0m${" ".repeat(pad)}`;
}

/** Render one body row with reverse-video selection highlighting and full-width opaque padding. */
export function renderHighlightedBodyRow(
	rawLine: string,
	plainLine: string,
	lineIndex: number,
	range: CopyRange | null,
	cursorLine: number | null,
	width: number,
): string {
	const safeWidth = Math.max(1, Math.floor(width));
	if (range) {
		const norm = normalizeCopyRange(range.start, range.end);
		if (lineIndex >= norm.start.line && lineIndex <= norm.end.line) {
			const lineWidth = visibleWidth(plainLine);
			const selStart = lineIndex === norm.start.line ? Math.min(norm.start.col, lineWidth) : 0;
			const selEnd = lineIndex === norm.end.line ? Math.min(norm.end.col, lineWidth) : Math.max(lineWidth, 1);
			if (selEnd > selStart || norm.start.line !== norm.end.line) {
				const { before, selected, after } = partitionLineByColumns(plainLine, selStart, selEnd);
				const shownSelected = selected.length > 0 ? selected : lineIndex < norm.end.line ? " " : "";
				return fillOpaqueRow(`${before}\x1b[7m${shownSelected}\x1b[0m${after}`, safeWidth);
			}
		}
	}

	if (cursorLine === lineIndex) {
		const body = truncateToWidth(plainLine, safeWidth, "");
		const pad = Math.max(0, safeWidth - visibleWidth(body));
		return `\x1b[48;5;236m${body}${" ".repeat(pad)}\x1b[0m`;
	}

	return fillOpaqueRow(rawLine, safeWidth);
}
