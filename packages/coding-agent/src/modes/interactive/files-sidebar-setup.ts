import { basename } from "node:path";
import type { Component, TUI } from "omk-tui";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { setupChatWheelScroll } from "./components/chat-wheel-scroll.ts";
import { FilePreviewDrawerComponent } from "./components/file-preview-drawer.ts";
import { FilesSidebarComponent } from "./components/files-sidebar.ts";
import { createFilesSidebarToastStore, type FilesSidebarDragVisual } from "./components/files-sidebar-drag.ts";
import {
	FILES_SIDEBAR_MIN_COLS,
	FILES_SIDEBAR_MIN_ROWS,
	type FilesSidebarDisplayState,
	type FilesSidebarMode,
	FilesSidebarModel,
	filesSidebarDisplayState,
	filesSidebarGutterWidth,
} from "./components/files-sidebar-model.ts";
import { enableDefaultProcessMouseMode, setProcessMouseMode } from "./components/files-sidebar-mouse.ts";
import { formatCopyToast } from "./components/files-sidebar-render.ts";
import { attachTuiMouseRouting, setupTuiDragSelection } from "./components/tui-drag-selection.ts";
import { dispatchFilesCommand, dispatchTodosCommand } from "./todos-visibility.ts";
import { isTuiIdePluginEnabled, mountLeanTodosOnMode } from "./tui-ide-plugin.ts";

export { runFilesSlashCommand } from "./todos-visibility.ts";

export interface FilesSidebarSetupOptions {
	readonly ui: TUI;
	readonly settingsManager: SettingsManager;
	readonly getCwd: () => string;
	readonly getEditor: () => Component;
	readonly insertTextIntoEditor: (text: string) => void;
	readonly onStateChange?: () => void;
	readonly onCopySelection?: (text: string) => void | Promise<void>;
}

export interface FilesSidebarController {
	readonly model?: FilesSidebarModel;
	readonly sidebar?: FilesSidebarComponent;
	readonly preview?: FilePreviewDrawerComponent;
	/** What the header should show: the saved mode, or "narrow" when the terminal cannot fit the sidebar. */
	getDisplayState(): FilesSidebarDisplayState;
	toggle(): void;
	focus(): void;
	setMode(mode: FilesSidebarMode, persist?: boolean): void;
	setMouseEnabled(enabled: boolean): void;
	isTodosVisible(): boolean;
	toggleTodos(): void;
	setTodosVisible(visible: boolean, persist?: boolean): void;
	syncRootDir(cwd: string): void;
	handleCommand(arg: string): string;
	handleTodosCommand(arg: string): string;
}

export type ActiveFilesSidebarController = FilesSidebarController & {
	readonly model: FilesSidebarModel;
	readonly sidebar: FilesSidebarComponent;
	readonly preview: FilePreviewDrawerComponent;
};

export function setupFilesSidebar(options: FilesSidebarSetupOptions): ActiveFilesSidebarController {
	const { ui, settingsManager, getCwd, getEditor, insertTextIntoEditor, onStateChange } = options;
	const initialMode: FilesSidebarMode = settingsManager.getShowFilesSidebar() ? "open" : "hidden";
	const model = new FilesSidebarModel(getCwd(), initialMode);
	let todosVisible = settingsManager.getShowTodos();
	let mouseEnabled = process.stdout.isTTY === true && process.env.OMK_TUI_MOUSE !== "0";
	const setMouseMode = (enable: boolean): void => {
		mouseEnabled = enable;
		setProcessMouseMode(enable);
	};
	enableDefaultProcessMouseMode();
	const syncCwdIfChanged = (): void => {
		const cwd = getCwd();
		if (cwd && cwd !== model.getRootDir()) model.setRootDir(cwd);
	};

	const returnFocusToEditor = (): void => {
		ui.setFocus(getEditor());
		ui.requestRender();
	};

	const toastStore = createFilesSidebarToastStore(() => ui.requestRender());
	let getDragVisual: () => FilesSidebarDragVisual = () => ({ kind: "idle" });

	const insertPath = (relPath: string): void => {
		model.closePreview();
		insertTextIntoEditor(`${relPath} `);
		toastStore.show("ok", `✓ Inserted ${basename(relPath) || relPath}`);
		returnFocusToEditor();
	};

	const gutterWidth = (width: number, height: number): number => {
		syncCwdIfChanged();
		return filesSidebarGutterWidth(model.getMode(), model.getWidth(), width, height);
	};

	const reservedLeftGutter = (width: number, height: number): number => {
		const w = gutterWidth(width, height);
		return w > 0 ? w + 1 : 0;
	};

	const sidebarVisible = (width: number, height: number): boolean => gutterWidth(width, height) > 0;

	const sidebar = new FilesSidebarComponent(model, {
		getRows: () => ui.terminal.rows,
		requestRender: () => {
			onStateChange?.();
			ui.requestRender();
		},
		onInsertPath: insertPath,
		onReturnFocus: returnFocusToEditor,
		onToggleMode: () => controller.toggle(),
		getDragVisual: () => getDragVisual(),
		getToast: () => toastStore.get(),
	});

	const preview = new FilePreviewDrawerComponent(model, () => ui.terminal.rows);

	// Mount chat scroll overlay below sidebar/preview in focusOrder so side rails and preview stay on top.
	const chatWheelScroll = setupChatWheelScroll({
		ui,
		getLeftGutter: reservedLeftGutter,
		getEditor,
		isSidebarFocused: () => sidebar.focused,
	});
	const dragSelection = setupTuiDragSelection({
		ui,
		getLeftGutter: reservedLeftGutter,
		onCopy: options.onCopySelection,
		onCopyFeedback: (outcome, text) => {
			const next = formatCopyToast(outcome, text);
			toastStore.show(next.kind, next.message);
		},
	});

	ui.showOverlay(sidebar, {
		anchor: "top-left",
		width: (termWidth, termHeight) => Math.max(3, gutterWidth(termWidth, termHeight)),
		maxHeight: "100%",
		nonCapturing: true,
		visible: sidebarVisible,
	});

	ui.showOverlay(preview, {
		anchor: "bottom-right",
		width: (termWidth, termHeight) => {
			const left = gutterWidth(termWidth, termHeight);
			return Math.max(20, termWidth - (left > 0 ? left + 1 : 0));
		},
		maxHeight: "45%",
		nonCapturing: true,
		visible: (width, height) =>
			model.getPreview() !== null && width >= FILES_SIDEBAR_MIN_COLS && height >= FILES_SIDEBAR_MIN_ROWS,
	});

	ui.setLeftGutter(reservedLeftGutter);

	const mouseRouting = attachTuiMouseRouting({
		ui,
		model,
		getLeftGutter: reservedLeftGutter,
		getTreeViewportRows: () => sidebar.getTreeViewportRows(),
		dragSelection,
		attachChatWheel: () => chatWheelScroll.attachInputListener(),
		onToggleFiles: () => controller.toggle(),
		onToggleTodos: () => controller.toggleTodos(),
		onFocusSidebar: () => controller.focus(),
		onReturnFocus: returnFocusToEditor,
		onInsertPath: insertPath,
		onRequestRender: () => {
			onStateChange?.();
			ui.requestRender();
		},
	});
	getDragVisual = mouseRouting.getDragVisual;

	const controller: ActiveFilesSidebarController = {
		model,
		sidebar,
		preview,
		getDisplayState: () => filesSidebarDisplayState(model.getMode(), ui.terminal.columns, ui.terminal.rows),
		toggle() {
			const next = model.toggleMode();
			settingsManager.setShowFilesSidebar(next !== "hidden");
			if (next !== "open") {
				model.closePreview();
				ui.setFocus(getEditor());
			}
			onStateChange?.();
			ui.requestRender();
		},
		focus() {
			syncCwdIfChanged();
			if (model.getMode() !== "open") {
				model.setMode("open");
				settingsManager.setShowFilesSidebar(true);
			}
			ui.setFocus(sidebar);
			onStateChange?.();
			ui.requestRender();
		},
		setMode(mode, persist = true) {
			model.setMode(mode);
			if (persist) settingsManager.setShowFilesSidebar(mode !== "hidden");
			if (mode !== "open") {
				model.closePreview();
				ui.setFocus(getEditor());
			}
			onStateChange?.();
			ui.requestRender();
		},
		setMouseEnabled: (enabled) => setMouseMode(enabled),
		isTodosVisible: () => todosVisible,
		toggleTodos: () => controller.setTodosVisible(!todosVisible, true),
		setTodosVisible(visible, persist = true) {
			todosVisible = visible;
			if (persist) settingsManager.setShowTodos(visible);
			onStateChange?.();
			ui.requestRender();
		},
		syncRootDir(cwd) {
			model.setRootDir(cwd);
			ui.requestRender();
		},
		handleCommand: (arg) =>
			dispatchFilesCommand(
				{
					getMode: () => model.getMode(),
					setMode: (m, persist) => controller.setMode(m, persist),
					toggle: () => controller.toggle(),
					focus: () => controller.focus(),
					startSearch: (q) => model.startSearch(q),
					expandMore: () => model.expandExplorationLimit(),
					setMouseMode,
					isMouseEnabled: () => mouseEnabled,
					getSavedShowFilesSidebar: () => settingsManager.getGlobalSettings().showFilesSidebar,
				},
				arg,
			),
		handleTodosCommand: (arg) => dispatchTodosCommand(controller, arg),
	};

	return controller;
}

export interface FilesKeyBinder {
	onAction(action: "app.files.toggle" | "app.files.focus" | "app.todos.toggle", handler: () => void): void;
}

export function mountFilesSidebarOnMode(
	ui: TUI,
	settingsManager: SettingsManager,
	getCwd: () => string,
	getEditor: () => Component & { getText(): string; setText(text: string): void },
	keyBinder: FilesKeyBinder,
	onStateChange: () => void,
	footer?: { setTodosVisibilityGetter?(fn: () => boolean): void },
): FilesSidebarController | undefined {
	if (!isTuiIdePluginEnabled()) return mountLeanTodosOnMode(ui, settingsManager, keyBinder, onStateChange, footer);
	const ctrl = setupFilesSidebar({
		ui,
		settingsManager,
		getCwd,
		getEditor,
		insertTextIntoEditor: (t) => {
			const ed = getEditor();
			ed.setText(`${ed.getText()}${t}`);
		},
		onStateChange,
	});
	footer?.setTodosVisibilityGetter?.(() => ctrl.isTodosVisible());
	keyBinder.onAction("app.files.toggle", () => ctrl.toggle());
	keyBinder.onAction("app.files.focus", () => ctrl.focus());
	keyBinder.onAction("app.todos.toggle", () => ctrl.toggleTodos());
	return ctrl;
}
