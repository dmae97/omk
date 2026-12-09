/**
 * Coordinates the live progress diagram widget with the host Working loader so
 * both surfaces never overlap, duplicate timers, or shatter at narrow widths.
 */

import { type Component, type TUI, truncateToWidth } from "omk-tui";
import type { ExtensionContext } from "./extensions/types.ts";
import type { ProgressDiagramMode, ProgressDiagramState } from "./progress-diagram.ts";
import { renderProgressDiagramLines } from "./progress-diagram-render.ts";

export const PROGRESS_DIAGRAM_WIDGET_KEY = "omk-progress-diagram";

export interface ProgressDiagramSnapshot {
	readonly mode: ProgressDiagramMode;
	readonly state: ProgressDiagramState;
	readonly running: boolean;
}

export class ProgressDiagramSurface {
	private readonly readSnapshot: () => ProgressDiagramSnapshot;
	private readonly now: () => number;
	private workingHiddenByUs = false;
	private mountedWidget: Component | undefined;
	private mountedTui: TUI | undefined;
	private activeCwd = "";

	constructor(readSnapshot: () => ProgressDiagramSnapshot, now: () => number) {
		this.readSnapshot = readSnapshot;
		this.now = now;
	}

	resetHostRefs(): void {
		this.workingHiddenByUs = false;
		this.mountedWidget = undefined;
		this.mountedTui = undefined;
	}

	releaseWorking(ctx?: ExtensionContext): void {
		this.mountedWidget = undefined;
		this.mountedTui = undefined;
		if (!ctx?.hasUI || !this.workingHiddenByUs) return;
		ctx.ui.setWorkingMessage(undefined);
		ctx.ui.setWorkingVisible?.(true);
		this.workingHiddenByUs = false;
	}

	sync(ctx: ExtensionContext, isRunning: boolean): void {
		if (!ctx.hasUI) return;
		this.activeCwd = ctx.cwd;
		const snap = this.readSnapshot();
		const ownsWorking = snap.mode !== "off" && (snap.state.stage !== "idle" || !isRunning);
		this.syncWorkingOwnership(ctx, ownsWorking);

		if (snap.mode === "off" || snap.state.stage === "idle") {
			this.mountedWidget = undefined;
			this.mountedTui = undefined;
			ctx.ui.setWidget(PROGRESS_DIAGRAM_WIDGET_KEY, undefined);
			return;
		}
		if (this.mountedWidget && this.mountedTui) {
			this.mountedTui.requestRender();
			return;
		}
		let created = false;
		ctx.ui.setWidget(
			PROGRESS_DIAGRAM_WIDGET_KEY,
			(tui, uiTheme): Component & { dispose(): void } => {
				created = true;
				const widget: Component & { dispose(): void } = {
					render: (width: number): string[] => {
						const current = this.readSnapshot();
						if (current.mode === "off" || current.state.stage === "idle" || width <= 0) return [];
						const raw = renderProgressDiagramLines(current.state, {
							mode: current.mode,
							nowMs: this.now(),
							cwd: this.activeCwd,
							theme: uiTheme,
							maxWidth: Math.max(1, width - 2),
							interruptHint: current.running ? "esc interrupt" : undefined,
						});
						return raw ? raw.map((line) => truncateToWidth(` ${line}`, width, "…")) : [];
					},
					invalidate(): void {},
					dispose: (): void => {
						if (this.mountedWidget === widget) {
							this.mountedWidget = undefined;
							this.mountedTui = undefined;
						}
					},
				};
				this.mountedWidget = widget;
				this.mountedTui = tui;
				return widget;
			},
			{ placement: "aboveEditor" },
		);
		if (!created) {
			const lines = renderProgressDiagramLines(snap.state, {
				mode: snap.mode,
				nowMs: this.now(),
				cwd: ctx.cwd,
				theme: ctx.ui.theme,
				interruptHint: isRunning ? "esc interrupt" : undefined,
			});
			ctx.ui.setWidget(PROGRESS_DIAGRAM_WIDGET_KEY, lines, { placement: "aboveEditor" });
		}
	}

	private syncWorkingOwnership(ctx: ExtensionContext, ownsWorking: boolean): void {
		if (ownsWorking && !this.workingHiddenByUs) {
			ctx.ui.setWorkingMessage(undefined);
			ctx.ui.setWorkingVisible?.(false);
			this.workingHiddenByUs = true;
		} else if (!ownsWorking && this.workingHiddenByUs) {
			ctx.ui.setWorkingMessage(undefined);
			ctx.ui.setWorkingVisible?.(true);
			this.workingHiddenByUs = false;
		}
	}
}
