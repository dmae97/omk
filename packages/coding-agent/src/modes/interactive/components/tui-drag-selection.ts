import type { TUI } from "omk-tui";
import { copyToClipboard } from "../../../utils/clipboard.ts";
import { handleOmkHeaderMouseClick } from "../todos-visibility.ts";
import { createFilesSidebarDragController, type FilesSidebarDragVisual } from "./files-sidebar-drag.ts";
import { type FilesSidebarModel, filesSidebarDisplayState } from "./files-sidebar-model.ts";
import {
	handleFilesSidebarMouse,
	isSgrLeftDrag,
	isSgrLeftPress,
	isSgrLeftRelease,
	isSgrWheelDown,
	isSgrWheelUp,
	parseSgrMouse,
	type SgrMouseEvent,
} from "./files-sidebar-mouse.ts";
import {
	applySelectionHighlight,
	clampCell,
	extractSelectedText,
	normalizeSelectionRange,
	resolveSelectionPane,
	type ScreenCell,
	type SelectionPaneBounds,
	type TuiDragSelectionState,
} from "./tui-drag-selection-model.ts";

export {
	applySelectionHighlight,
	extractSelectedText,
	normalizeSelectionRange,
	resolveSelectionPane,
	type ScreenCell,
	type SelectionPaneBounds,
	type TuiDragSelectionState,
};

export interface TuiDragSelectionOptions {
	readonly ui: TUI;
	readonly getLeftGutter: (termWidth: number, termHeight: number) => number;
	readonly onCopy?: (text: string) => void | Promise<void>;
	readonly onCopyFeedback?: (outcome: "optimistic" | "failed", text: string) => void;
}

export interface TuiDragSelectionController {
	handleActiveDragOrRelease(mouse: SgrMouseEvent): boolean;
	handleUnhandledMouse(mouse: SgrMouseEvent, overridePane?: SelectionPaneBounds): boolean;
	startDragInPane(anchor: ScreenCell, focus: ScreenCell, pane: SelectionPaneBounds): void;
	updateDragFocus(focus: ScreenCell): void;
	finishDragAt(end: ScreenCell): void;
	handleKeyInput(data: string): { consume: true } | undefined;
	clear(): void;
	getState(): TuiDragSelectionState;
}

export function setupTuiDragSelection(options: TuiDragSelectionOptions): TuiDragSelectionController {
	const { ui, getLeftGutter } = options;
	const copyText = options.onCopy ?? copyToClipboard;

	let state: TuiDragSelectionState = { kind: "idle" };

	const activeRange = (): { start: ScreenCell; end: ScreenCell; pane: SelectionPaneBounds } | null => {
		if (state.kind === "dragging" && state.moved) {
			return { ...normalizeSelectionRange(state.anchor, state.focus), pane: state.pane };
		}
		if (state.kind === "selected") return { start: state.start, end: state.end, pane: state.pane };
		return null;
	};

	const clear = (): void => {
		if (state.kind === "idle") return;
		const hadHighlight = state.kind === "selected" || state.moved;
		state = { kind: "idle" };
		if (hadHighlight) ui.requestRender();
	};

	const copySelection = (start: ScreenCell, end: ScreenCell, pane: SelectionPaneBounds): void => {
		const text = extractSelectedText(ui.getViewportLines(), start, end, pane);
		if (!text.trim()) return;
		options.onCopyFeedback?.("optimistic", text);
		try {
			const res = copyText(text);
			if (res && typeof res.catch === "function") void res.catch(() => options.onCopyFeedback?.("failed", text));
		} catch {
			options.onCopyFeedback?.("failed", text);
		}
	};

	ui.setViewportDecorator((viewportLines, width, height) => {
		if (state.kind !== "idle" && (state.termWidth !== width || state.termHeight !== height)) {
			state = { kind: "idle" };
			return [...viewportLines];
		}
		const range = activeRange();
		return range
			? applySelectionHighlight(viewportLines, range.start, range.end, range.pane, width)
			: (viewportLines as string[]);
	});

	const clampToTerminal = (col: number, row: number): ScreenCell => ({
		col: clampCell(col, 1, Math.max(1, ui.terminal.columns)),
		row: clampCell(row, 1, Math.max(1, ui.terminal.rows)),
	});

	const updateDragFocus = (focus: ScreenCell): void => {
		if (state.kind !== "dragging") return;
		const cell = clampToTerminal(focus.col, focus.row);
		const moved = state.moved || cell.col !== state.anchor.col || cell.row !== state.anchor.row;
		if (cell.col !== state.focus.col || cell.row !== state.focus.row || moved !== state.moved) {
			state = { ...state, focus: cell, moved };
			if (moved) ui.requestRender();
		}
	};

	const finishDragAt = (end: ScreenCell): void => {
		if (state.kind !== "dragging") return;
		const cell = clampToTerminal(end.col, end.row);
		const moved = state.moved || cell.col !== state.anchor.col || cell.row !== state.anchor.row;
		if (!moved) {
			state = { kind: "idle" };
			return;
		}
		const { start, end: normEnd } = normalizeSelectionRange(state.anchor, cell);
		const { pane, termWidth, termHeight } = state;
		state = { kind: "selected", start, end: normEnd, pane, termWidth, termHeight };
		copySelection(start, normEnd, pane);
		ui.requestRender();
	};

	const startDragInPane = (anchor: ScreenCell, focus: ScreenCell, pane: SelectionPaneBounds): void => {
		const termWidth = Math.max(1, ui.terminal.columns);
		const termHeight = Math.max(1, ui.terminal.rows);
		const hadHighlight = state.kind === "selected" || (state.kind === "dragging" && state.moved);
		const a = clampToTerminal(anchor.col, anchor.row);
		const f = clampToTerminal(focus.col, focus.row);
		const moved = a.col !== f.col || a.row !== f.row;
		state = { kind: "dragging", anchor: a, focus: f, moved, pane, termWidth, termHeight };
		if (moved || hadHighlight) ui.requestRender();
	};

	return {
		handleActiveDragOrRelease(mouse: SgrMouseEvent): boolean {
			if (state.kind !== "dragging") return false;
			if (isSgrLeftDrag(mouse)) {
				updateDragFocus(mouse);
				return true;
			}
			if (isSgrLeftRelease(mouse)) {
				finishDragAt(mouse);
				return true;
			}
			return false;
		},

		handleUnhandledMouse(mouse: SgrMouseEvent, overridePane?: SelectionPaneBounds): boolean {
			if (isSgrLeftPress(mouse)) {
				const termWidth = Math.max(1, ui.terminal.columns);
				const termHeight = Math.max(1, ui.terminal.rows);
				const pane =
					overridePane ??
					resolveSelectionPane(
						clampCell(mouse.col, 1, termWidth),
						getLeftGutter(termWidth, termHeight),
						ui.contentWidth,
						termWidth,
					);
				startDragInPane(mouse, mouse, pane);
			}
			return true;
		},

		startDragInPane,
		updateDragFocus,
		finishDragAt,

		handleKeyInput(data: string): { consume: true } | undefined {
			if (state.kind === "idle") return undefined;
			if (state.kind === "selected" && (data === "\x03" || data === "\x1b[99;5u")) {
				copySelection(state.start, state.end, state.pane);
				clear();
				return { consume: true };
			}
			clear();
			return undefined;
		},

		clear,
		getState: () => state,
	};
}

export interface TuiMouseWiringOptions {
	readonly ui: TUI;
	readonly model: FilesSidebarModel;
	readonly getLeftGutter: (termWidth: number, termHeight: number) => number;
	readonly getTreeViewportRows: () => number;
	readonly isHeaderVisible?: () => boolean;
	readonly dragSelection: TuiDragSelectionController;
	readonly attachChatWheel: () => void;
	readonly onToggleFiles: () => void;
	readonly onToggleTodos: () => void;
	readonly onFocusSidebar: () => void;
	readonly onReturnFocus: () => void;
	readonly onInsertPath: (relPath: string) => void;
	readonly onRequestRender: () => void;
}

export function attachTuiMouseRouting(options: TuiMouseWiringOptions): { getDragVisual: () => FilesSidebarDragVisual } {
	const { ui, model, getLeftGutter, getTreeViewportRows, dragSelection } = options;
	const sidebarDrag = createFilesSidebarDragController();
	const clearSidebarDrag = () => {
		const hadVisual = sidebarDrag.getVisual().kind !== "idle";
		sidebarDrag.clear();
		if (hadVisual) options.onRequestRender();
	};
	ui.addInputListener((data) => {
		const mouse = parseSgrMouse(data);
		if (!mouse) {
			clearSidebarDrag();
			return dragSelection.handleKeyInput(data);
		}
		if (isSgrWheelUp(mouse) || isSgrWheelDown(mouse)) {
			dragSelection.clear();
			clearSidebarDrag();
		}
		const mouseBase = {
			model,
			termWidth: ui.terminal.columns,
			termHeight: ui.terminal.rows,
			treeViewportRows: getTreeViewportRows(),
			onFocusSidebar: options.onFocusSidebar,
			onInsertPath: options.onInsertPath,
			onRequestRender: options.onRequestRender,
		};
		if (sidebarDrag.handleMouse(mouse, { ...mouseBase, textSelection: dragSelection })) return { consume: true };
		if (dragSelection.handleActiveDragOrRelease(mouse)) return { consume: true };
		const headerHit =
			isSgrLeftPress(mouse) &&
			handleOmkHeaderMouseClick(
				mouse.col,
				mouse.row,
				getLeftGutter(ui.terminal.columns, ui.terminal.rows),
				ui.contentWidth,
				ui.terminal.rows,
				filesSidebarDisplayState(model.getMode(), ui.terminal.columns, ui.terminal.rows),
				options.onToggleFiles,
				options.onToggleTodos,
				options.isHeaderVisible?.() ?? ui.viewportTop === 0,
			);
		if (
			headerHit ||
			handleFilesSidebarMouse(mouse, {
				...mouseBase,
				onReturnFocus: options.onReturnFocus,
				onToggleMode: options.onToggleFiles,
			})
		) {
			dragSelection.clear();
			return { consume: true };
		}
		return undefined;
	});
	options.attachChatWheel();
	ui.addInputListener((data) => {
		const mouse = parseSgrMouse(data);
		if (!mouse) return undefined;
		const previewPane = sidebarDrag.resolvePreviewDragPane(mouse, model, ui.terminal.columns, ui.terminal.rows);
		return dragSelection.handleUnhandledMouse(mouse, previewPane) ? { consume: true } : undefined;
	});
	return { getDragVisual: () => sidebarDrag.getVisual() };
}
