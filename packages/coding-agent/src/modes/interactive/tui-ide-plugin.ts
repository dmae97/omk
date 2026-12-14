import type { TUI } from "omk-tui";
import type { SettingsManager } from "../../core/settings-manager.ts";
import type { FilesSidebarDisplayState } from "./components/files-sidebar-model.ts";
import { dispatchTodosCommand } from "./todos-visibility.ts";

export const TUI_IDE_PLUGIN_ENV = "OMK_TUI_IDE_PLUGIN";
export const MINIMAL_CLI_ENV = "OMK_MINIMAL_CLI";

export interface TuiIdePluginManifest {
	readonly id: "omk-tui-ide";
	readonly version: "1.0.0";
	readonly features: readonly ["files-sidebar", "progress-diagram"];
}

export const TUI_IDE_PLUGIN_MANIFEST: TuiIdePluginManifest = Object.freeze({
	id: "omk-tui-ide",
	version: "1.0.0",
	features: ["files-sidebar", "progress-diagram"] as const,
});

const OFF_RE = /^(?:0|false|off|disable|disabled|no|minimal)$/i;

/**
 * Optional `omk-tui-ide` plugin boundary separating TUI file explorer (Ctrl+B)
 * and React Flow progress diagram overlays from the lean verification core.
 */
export function isTuiIdePluginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	if (env[MINIMAL_CLI_ENV]?.trim() === "1") return false;
	const raw = env[TUI_IDE_PLUGIN_ENV]?.trim();
	if (!raw) return true;
	return !OFF_RE.test(raw);
}

export interface TuiIdePluginStatus {
	readonly manifest: TuiIdePluginManifest;
	readonly enabled: boolean;
	readonly mode: "ide-overlays" | "lean-core";
}

export function resolveTuiIdePluginStatus(env: NodeJS.ProcessEnv = process.env): TuiIdePluginStatus {
	const enabled = isTuiIdePluginEnabled(env);
	return {
		manifest: TUI_IDE_PLUGIN_MANIFEST,
		enabled,
		mode: enabled ? "ide-overlays" : "lean-core",
	};
}

/** Execute an IDE overlay mounter only when the optional `omk-tui-ide` plugin is active. */
export function runWithTuiIdePlugin<T>(mount: () => T, env: NodeJS.ProcessEnv = process.env): T | undefined {
	if (!isTuiIdePluginEnabled(env)) return undefined;
	return mount();
}

export interface LeanTodosController {
	readonly model?: undefined;
	readonly sidebar?: undefined;
	readonly preview?: undefined;
	getDisplayState(): FilesSidebarDisplayState;
	toggle(): void;
	focus(): void;
	setMode(): void;
	setMouseEnabled(): void;
	isTodosVisible(): boolean;
	toggleTodos(): void;
	setTodosVisible(visible: boolean, persist?: boolean): void;
	syncRootDir(): void;
	handleCommand(arg: string): string;
	handleTodosCommand(arg: string): string;
}

/**
 * Zero-overlay `/todos` and `Alt+T` controller mounted when `omk-tui-ide` is disabled
 * (`OMK_TUI_IDE_PLUGIN=0` or `OMK_MINIMAL_CLI=1`), keeping lean CLI free of file-explorer overlays.
 */
export function createLeanTodosOnlyController(
	ui: Pick<TUI, "requestRender">,
	settingsManager: Pick<SettingsManager, "getShowTodos" | "setShowTodos">,
	onStateChange?: () => void,
): LeanTodosController {
	let todosVisible = settingsManager.getShowTodos();
	const controller: LeanTodosController = {
		getDisplayState: () => "hidden",
		toggle: () => {},
		focus: () => {},
		setMode: () => {},
		setMouseEnabled: () => {},
		isTodosVisible: () => todosVisible,
		toggleTodos: () => controller.setTodosVisible(!todosVisible, true),
		setTodosVisible(visible, persist = true) {
			todosVisible = visible;
			if (persist) settingsManager.setShowTodos(visible);
			onStateChange?.();
			ui.requestRender();
		},
		syncRootDir: () => {},
		handleCommand: () =>
			"Files sidebar disabled (omk-tui-ide plugin off; unset OMK_TUI_IDE_PLUGIN=0 or OMK_MINIMAL_CLI=1 to enable)",
		handleTodosCommand: (arg) => dispatchTodosCommand(controller, arg),
	};
	return controller;
}

export function mountLeanTodosOnMode(
	ui: Pick<TUI, "requestRender">,
	settingsManager: Pick<SettingsManager, "getShowTodos" | "setShowTodos">,
	keyBinder: {
		onAction(action: "app.files.toggle" | "app.files.focus" | "app.todos.toggle", handler: () => void): void;
	},
	onStateChange?: () => void,
	footer?: { setTodosVisibilityGetter?(fn: () => boolean): void },
): LeanTodosController {
	const lean = createLeanTodosOnlyController(ui, settingsManager, onStateChange);
	footer?.setTodosVisibilityGetter?.(() => lean.isTodosVisible());
	keyBinder.onAction("app.todos.toggle", () => lean.toggleTodos());
	return lean;
}
