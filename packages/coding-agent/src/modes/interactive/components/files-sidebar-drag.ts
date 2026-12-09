/**
 * Local repo sidebar drag gestures:
 * 1. Border drag (`│` at `gutter` or `gutter + 1`, row >= 2): live sidebar width resize.
 * 2. Row drag across border into editor (`col > gutter + 1`): drag-and-drop `@path` insert.
 * 3. Row drag within sidebar (`col <= gutter - 1`): live text drag-selection & clipboard copy.
 * 4. Plain click without movement: preserve exact select + open/toggle behavior.
 */

import {
	computePreviewDrawerLayout,
	FILES_SIDEBAR_MIN_COLS,
	FILES_SIDEBAR_MIN_ROWS,
	type FilesSidebarModel,
	filesSidebarGutterWidth,
} from "./files-sidebar-model.ts";
import { isSgrLeftDrag, isSgrLeftPress, isSgrLeftRelease, type SgrMouseEvent } from "./files-sidebar-mouse.ts";
import type { ScreenCell, SelectionPaneBounds } from "./tui-drag-selection-model.ts";

export type FilesSidebarDragState =
	| { readonly kind: "idle" }
	| { readonly kind: "resizing"; readonly lastWidth: number }
	| {
			readonly kind: "pending-row";
			readonly anchor: ScreenCell;
			readonly entryPath: string;
			readonly rowIndex: number;
			readonly gutter: number;
			readonly draggingText: boolean;
			readonly overEditor: boolean;
	  };

export interface FilesSidebarTextSelectionBridge {
	startDragInPane(anchor: ScreenCell, focus: ScreenCell, pane: SelectionPaneBounds): void;
	updateDragFocus(focus: ScreenCell): void;
	finishDragAt(end: ScreenCell): void;
	clear(): void;
}

export interface FilesSidebarDragContext {
	readonly model: FilesSidebarModel;
	readonly termWidth: number;
	readonly termHeight: number;
	readonly treeViewportRows: number;
	readonly onFocusSidebar: () => void;
	readonly onInsertPath: (relPath: string) => void;
	readonly onRequestRender: () => void;
	readonly textSelection: FilesSidebarTextSelectionBridge;
}

export type FilesSidebarDragVisual =
	| { readonly kind: "idle" }
	| { readonly kind: "resizing"; readonly width: number }
	| { readonly kind: "dragging-drop"; readonly entryPath: string; readonly rowIndex: number };

export type FilesSidebarToast =
	| { readonly kind: "ok"; readonly message: string }
	| { readonly kind: "error"; readonly message: string };

export interface FilesSidebarToastStore {
	show(kind: "ok" | "error", message: string): void;
	get(): FilesSidebarToast | null;
	clear(): void;
}

export function createFilesSidebarToastStore(onChange: () => void, ttlMs = 2000): FilesSidebarToastStore {
	let toast: FilesSidebarToast | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	};
	return {
		show(kind, message) {
			stop();
			toast = { kind, message };
			onChange();
			if (ttlMs > 0) {
				timer = setTimeout(() => {
					timer = undefined;
					toast = null;
					onChange();
				}, ttlMs);
				if (typeof timer === "object" && "unref" in timer) timer.unref();
			}
		},
		get: () => toast,
		clear() {
			stop();
			if (!toast) return;
			toast = null;
			onChange();
		},
	};
}

export interface FilesSidebarDragController {
	handleMouse(event: SgrMouseEvent, ctx: FilesSidebarDragContext): boolean;
	resolvePreviewDragPane(
		event: SgrMouseEvent,
		model: FilesSidebarModel,
		termWidth: number,
		termHeight: number,
	): SelectionPaneBounds | undefined;
	clear(): void;
	getState(): FilesSidebarDragState;
	getVisual(): FilesSidebarDragVisual;
}

const TREE_BODY_TOP_ROW = 5;

export function createFilesSidebarDragController(): FilesSidebarDragController {
	let state: FilesSidebarDragState = { kind: "idle" };

	return {
		handleMouse(event: SgrMouseEvent, ctx: FilesSidebarDragContext): boolean {
			const { model, termWidth, termHeight, treeViewportRows } = ctx;
			const gutter = filesSidebarGutterWidth(model.getMode(), model.getWidth(), termWidth, termHeight);

			if (state.kind === "resizing") {
				if (isSgrLeftDrag(event)) {
					const next = model.setWidth(Math.min(event.col, Math.max(20, termWidth - 40)));
					if (next !== state.lastWidth) {
						state = { kind: "resizing", lastWidth: next };
						ctx.onRequestRender();
					}
					return true;
				}
				if (isSgrLeftRelease(event)) {
					state = { kind: "idle" };
					ctx.onRequestRender();
					return true;
				}
				state = { kind: "idle" };
			}

			if (state.kind === "pending-row") {
				if (isSgrLeftDrag(event)) {
					const moved = event.col !== state.anchor.col || event.row !== state.anchor.row;
					if (!moved) return true;
					if (event.col > state.gutter + 1) {
						if (state.draggingText) ctx.textSelection.clear();
						const becameDrop = !state.overEditor;
						state = { ...state, draggingText: false, overEditor: true };
						if (becameDrop) ctx.onRequestRender();
						return true;
					}
					const leftDrop = state.overEditor;
					const focus: ScreenCell = { col: Math.min(event.col, Math.max(1, state.gutter - 1)), row: event.row };
					if (!state.draggingText) {
						ctx.textSelection.startDragInPane(state.anchor, focus, {
							minCol: 1,
							maxCol: Math.max(1, state.gutter - 1),
						});
					} else {
						ctx.textSelection.updateDragFocus(focus);
					}
					state = { ...state, draggingText: true, overEditor: false };
					if (leftDrop) ctx.onRequestRender();
					return true;
				}
				if (isSgrLeftRelease(event)) {
					const current = state;
					state = { kind: "idle" };
					if (current.overEditor || event.col > current.gutter + 1) {
						ctx.textSelection.clear();
						ctx.onInsertPath(current.entryPath);
						return true;
					}
					if (current.draggingText) {
						ctx.textSelection.finishDragAt({
							col: Math.min(event.col, Math.max(1, current.gutter - 1)),
							row: event.row,
						});
						return true;
					}
					const entry = model.selectVisibleIndex(current.rowIndex, treeViewportRows);
					if (entry) {
						model.setFiltering(false);
						ctx.onFocusSidebar();
						model.activateSelected();
						ctx.onRequestRender();
					}
					return true;
				}
				state = { kind: "idle" };
			}

			if (gutter <= 0 || model.getMode() !== "open" || !isSgrLeftPress(event)) return false;

			// 1. Border press (`│` at gutter or 1-col divider gap, below row 1 toolbar) -> live drag resize.
			if ((event.col === gutter || event.col === gutter + 1) && event.row >= 2) {
				ctx.textSelection.clear();
				state = { kind: "resizing", lastWidth: model.getWidth() };
				ctx.onRequestRender();
				return true;
			}

			// 2. Tree body row press (excluding the `@` quick-insert hit columns at gutter-2..gutter-1).
			const bodyBottom = TREE_BODY_TOP_ROW + treeViewportRows - 1;
			if (event.col >= 1 && event.col < gutter - 2 && event.row >= TREE_BODY_TOP_ROW && event.row <= bodyBottom) {
				const rowIndex = model.getScrollOffset() + (event.row - TREE_BODY_TOP_ROW);
				const entry = model.getVisibleRows()[rowIndex]?.entry;
				if (!entry) return false;
				ctx.textSelection.clear();
				state = {
					kind: "pending-row",
					anchor: { col: event.col, row: event.row },
					entryPath: entry.path,
					rowIndex,
					gutter,
					draggingText: false,
					overEditor: false,
				};
				return true;
			}

			return false;
		},

		resolvePreviewDragPane(
			event: SgrMouseEvent,
			model: FilesSidebarModel,
			termWidth: number,
			termHeight: number,
		): SelectionPaneBounds | undefined {
			if (!model.getPreview() || termWidth < FILES_SIDEBAR_MIN_COLS || termHeight < FILES_SIDEBAR_MIN_ROWS) {
				return undefined;
			}
			const gutter = filesSidebarGutterWidth(model.getMode(), model.getWidth(), termWidth, termHeight);
			const { drawerTop } = computePreviewDrawerLayout(termHeight);
			if (event.col > gutter + 1 && event.row > drawerTop) {
				return { minCol: Math.min(termWidth, gutter + 3), maxCol: Math.max(gutter + 3, termWidth - 1) };
			}
			return undefined;
		},

		clear(): void {
			state = { kind: "idle" };
		},

		getState: () => state,

		getVisual(): FilesSidebarDragVisual {
			if (state.kind === "resizing") return { kind: "resizing", width: state.lastWidth };
			if (state.kind === "pending-row" && state.overEditor) {
				return { kind: "dragging-drop", entryPath: state.entryPath, rowIndex: state.rowIndex };
			}
			return { kind: "idle" };
		},
	};
}
