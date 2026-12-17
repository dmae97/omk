import { type Component, type Focusable, visibleWidth } from "omk-tui";
import {
	type CopyPoint,
	type CopyRange,
	type CopyViewportMetrics,
	clampScrollOffset,
	computeCopyViewport,
	type DragScrollDirection,
	extractSelectedText,
	mapMouseToBodyDrag,
	normalizeCopyRange,
	parseSgrMouseEvent,
	toPlainTranscriptLines,
} from "./transcript-copy-model.ts";
import { renderTranscriptCopyFrame, resolveCopyKeyAction } from "./transcript-copy-render.ts";

export const COPY_MOUSE_ON = "\x1b[?1002h\x1b[?1006h";
export const COPY_MOUSE_OFF = "\x1b[?1006l\x1b[?1002l";
const AUTO_SCROLL_INTERVAL_MS = 60;
const WHEEL_SCROLL_LINES = 3;

export interface TranscriptCopyViewOptions {
	readonly getLines: (width: number) => string[];
	readonly getTerminalRows: () => number;
	readonly onCopy: (text: string, lineCount: number) => Promise<void> | void;
	readonly onClose: () => void;
	readonly requestRender: () => void;
	readonly writeTerminal: (data: string) => void;
}

/** Full-viewport scrollable transcript copy overlay isolated from the prompt editor and sidebars. */
export class TranscriptCopyView implements Component, Focusable {
	private readonly options: TranscriptCopyViewOptions;
	private rawLines: string[] = [];
	private plainLines: string[] = [];
	private cachedWidth = -1;
	private scrollOffset = 0;
	private initializedScroll = false;
	private cursorLine = 0;
	private anchor: CopyPoint | null = null;
	private focusPoint: CopyPoint | null = null;
	private dragging = false;
	private visualMode = false;
	private mouseEnabled = false;
	private disposed = false;
	private statusMessage: string | null = null;
	private autoScrollTimer: ReturnType<typeof setInterval> | undefined;
	private autoScrollState: { dir: DragScrollDirection; step: number; col: number; row: number } | null = null;
	focused = false;

	constructor(options: TranscriptCopyViewOptions) {
		this.options = options;
	}

	activate(): void {
		if (this.disposed || this.mouseEnabled) return;
		this.mouseEnabled = true;
		this.options.writeTerminal(COPY_MOUSE_ON);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopAutoScroll();
		if (this.mouseEnabled) {
			this.mouseEnabled = false;
			this.options.writeTerminal(COPY_MOUSE_OFF);
		}
	}

	invalidate(): void {
		this.cachedWidth = -1;
	}
	getScrollOffset(): number {
		return this.scrollOffset;
	}
	getSelectionRange(): CopyRange | null {
		return this.anchor && this.focusPoint ? normalizeCopyRange(this.anchor, this.focusPoint) : null;
	}
	private viewport(): CopyViewportMetrics {
		return computeCopyViewport(this.options.getTerminalRows(), 2, 2);
	}

	private ensureLines(width: number): void {
		const safeWidth = Math.max(10, Math.floor(width));
		if (this.cachedWidth === safeWidth) return;
		this.cachedWidth = safeWidth;
		this.rawLines = this.options.getLines(safeWidth);
		this.plainLines = toPlainTranscriptLines(this.rawLines);
		const vp = this.viewport();
		const lastIdx = Math.max(0, this.plainLines.length - 1);
		const targetScroll = this.initializedScroll ? this.scrollOffset : this.plainLines.length;
		this.scrollOffset = clampScrollOffset(targetScroll, this.plainLines.length, vp.bodyRows);
		this.cursorLine = this.initializedScroll ? Math.max(0, Math.min(this.cursorLine, lastIdx)) : lastIdx;
		this.initializedScroll = true;
	}

	private stopAutoScroll(): void {
		if (this.autoScrollTimer) clearInterval(this.autoScrollTimer);
		this.autoScrollTimer = undefined;
		this.autoScrollState = null;
	}

	private updateAutoScroll(dir: DragScrollDirection, step: number, col: number, row: number): void {
		if (dir === 0 || step <= 0 || !this.dragging) {
			this.stopAutoScroll();
			return;
		}
		this.autoScrollState = { dir, step, col, row };
		if (this.autoScrollTimer) return;
		this.autoScrollTimer = setInterval(() => {
			if (this.disposed || !this.dragging || !this.autoScrollState) {
				this.stopAutoScroll();
				return;
			}
			const { dir: d, step: s, col: c, row: r } = this.autoScrollState;
			if (!this.applyDragScrollStep(d, s, c, r)) this.stopAutoScroll();
			else this.options.requestRender();
		}, AUTO_SCROLL_INTERVAL_MS);
		this.autoScrollTimer.unref?.();
	}

	private setFocusFromMouse(col: number, row: number, vp: CopyViewportMetrics): void {
		const mapped = mapMouseToBodyDrag(col, row, vp, this.scrollOffset, this.plainLines, false);
		this.focusPoint = { line: mapped.line, col: mapped.col };
		this.cursorLine = mapped.line;
	}

	private applyDragScrollStep(dir: DragScrollDirection, step: number, col: number, row: number): boolean {
		const vp = this.viewport();
		const nextOffset = clampScrollOffset(this.scrollOffset + dir * step, this.plainLines.length, vp.bodyRows);
		if (nextOffset === this.scrollOffset) return false;
		this.scrollOffset = nextOffset;
		this.setFocusFromMouse(col, row, vp);
		return true;
	}

	private closeView(): void {
		this.dispose();
		this.options.onClose();
	}

	private commitCopy(closeAfter: boolean): void {
		const range = this.getSelectionRange();
		const text = range ? extractSelectedText(this.plainLines, range) : this.plainLines.join("\n").trimEnd();
		if (!text) {
			this.statusMessage = "Nothing selected to copy";
			return;
		}
		const lineCount = text.split("\n").length;
		this.statusMessage = `Copied ${lineCount} line${lineCount === 1 ? "" : "s"} (${text.length} chars)`;
		void Promise.resolve(this.options.onCopy(text, lineCount)).catch(() => {
			this.statusMessage = "Clipboard copy failed";
			this.options.requestRender();
		});
		if (closeAfter) this.closeView();
	}

	private moveCursor(delta: number): void {
		if (this.plainLines.length === 0) return;
		const vp = this.viewport();
		this.cursorLine = Math.max(0, Math.min(this.plainLines.length - 1, this.cursorLine + delta));
		if (this.cursorLine < this.scrollOffset) this.scrollOffset = this.cursorLine;
		else if (this.cursorLine >= this.scrollOffset + vp.bodyRows)
			this.scrollOffset = clampScrollOffset(this.cursorLine - vp.bodyRows + 1, this.plainLines.length, vp.bodyRows);
		if (this.visualMode && this.anchor) {
			this.focusPoint = { line: this.cursorLine, col: visibleWidth(this.plainLines[this.cursorLine] ?? "") };
		}
	}

	handleInput(data: string): void {
		if (this.cachedWidth < 0) this.ensureLines(80);
		const mouse = parseSgrMouseEvent(data);
		if (mouse) {
			this.handleMouse(mouse);
			return;
		}
		this.handleKey(data);
	}

	private handleKey(data: string): void {
		this.dragging = false;
		this.stopAutoScroll();
		const action = resolveCopyKeyAction(
			data,
			this.viewport().bodyRows,
			this.plainLines.length,
			this.getSelectionRange() !== null,
		);
		if (!action) return;
		if (action.kind === "close") this.closeView();
		else if (action.kind === "copy") this.commitCopy(true);
		else if (action.kind === "move") this.moveCursor(action.delta);
		else if (action.kind === "toggle_visual") {
			this.visualMode = !this.visualMode;
			if (!this.visualMode) return;
			this.anchor = { line: this.cursorLine, col: 0 };
			this.focusPoint = { line: this.cursorLine, col: visibleWidth(this.plainLines[this.cursorLine] ?? "") };
			this.statusMessage = null;
		} else if (action.kind === "select_all" && this.plainLines.length > 0) {
			const lastLine = this.plainLines.length - 1;
			this.visualMode = false;
			this.anchor = { line: 0, col: 0 };
			this.focusPoint = { line: lastLine, col: visibleWidth(this.plainLines[lastLine] ?? "") };
			this.statusMessage = `Selected all ${this.plainLines.length} lines · press y/Enter to copy`;
		}
	}

	private handleMouse(mouse: NonNullable<ReturnType<typeof parseSgrMouseEvent>>): void {
		const vp = this.viewport();
		if ((mouse.button & 66) === 64 && !mouse.release) {
			const delta = (mouse.button & 1) === 0 ? -WHEEL_SCROLL_LINES : WHEEL_SCROLL_LINES;
			this.scrollOffset = clampScrollOffset(this.scrollOffset + delta, this.plainLines.length, vp.bodyRows);
			if (this.dragging) this.setFocusFromMouse(mouse.col, mouse.row, vp);
			return;
		}
		if (mouse.release) {
			if ((mouse.button & 64) !== 0 || (mouse.button & 3) !== 0) return;
			const wasDragging = this.dragging;
			this.dragging = false;
			this.stopAutoScroll();
			if (wasDragging) this.setFocusFromMouse(mouse.col, mouse.row, vp);
			const range = this.getSelectionRange();
			if (wasDragging && range && extractSelectedText(this.plainLines, range).length > 0) this.commitCopy(false);
			return;
		}
		if (!mouse.motion && (mouse.button & 3) === 0) {
			if (mouse.row < vp.bodyTopRow1 || mouse.row > vp.bodyBottomRow1) return;
			this.stopAutoScroll();
			const target = mapMouseToBodyDrag(mouse.col, mouse.row, vp, this.scrollOffset, this.plainLines, false);
			this.anchor = this.focusPoint = { line: target.line, col: target.col };
			this.cursorLine = target.line;
			this.dragging = true;
			this.visualMode = false;
			this.statusMessage = null;
			return;
		}
		if (!mouse.motion || !this.dragging || (mouse.button & 3) !== 0) return;
		const target = mapMouseToBodyDrag(mouse.col, mouse.row, vp, this.scrollOffset, this.plainLines, true);
		if (target.scrollDir !== 0) {
			this.applyDragScrollStep(target.scrollDir, target.scrollStep, mouse.col, mouse.row);
			this.updateAutoScroll(target.scrollDir, target.scrollStep, mouse.col, mouse.row);
		} else {
			this.stopAutoScroll();
			this.focusPoint = { line: target.line, col: target.col };
			this.cursorLine = target.line;
		}
	}

	render(width: number): string[] {
		const w = Math.max(10, Math.floor(width));
		this.ensureLines(w);
		const vp = this.viewport();
		this.scrollOffset = clampScrollOffset(this.scrollOffset, this.plainLines.length, vp.bodyRows);
		return renderTranscriptCopyFrame({
			rawLines: this.rawLines,
			plainLines: this.plainLines,
			viewport: vp,
			scrollOffset: this.scrollOffset,
			range: this.getSelectionRange(),
			cursorLine: this.dragging ? null : this.cursorLine,
			statusMessage: this.statusMessage,
			width: w,
		});
	}
}
