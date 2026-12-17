import type { Component, OverlayHandle, TUI } from "omk-tui";
import { copyToClipboard } from "../../utils/clipboard.ts";
import { TranscriptCopyView } from "./components/transcript-copy-view.ts";

export interface TranscriptCopyControllerDeps {
	readonly ui: TUI;
	readonly getTranscriptLines: (width: number) => string[];
	readonly getRestoreFocus: () => Component;
	readonly showStatus: (message: string) => void;
}

export interface CopyCommandDeps extends TranscriptCopyControllerDeps {
	readonly getLastAssistantText: () => string | undefined;
	readonly showWarning: (message: string) => void;
	readonly showError: (message: string) => void;
}

/** Coordinates full-viewport scrollable body copy overlay lifecycle for InteractiveMode. */
export class TranscriptCopyController {
	private active: { view: TranscriptCopyView; handle: OverlayHandle } | undefined;

	get isActive(): boolean {
		return this.active !== undefined;
	}

	async runCopyCommand(commandText: string, deps: CopyCommandDeps): Promise<void> {
		const arg = commandText
			.replace(/^\/copy\s*/, "")
			.trim()
			.toLowerCase();
		if (arg === "select" || arg === "view" || arg === "body") {
			this.open(deps);
			return;
		}
		if (arg && arg !== "last") {
			deps.showWarning("Usage: /copy [last|select]");
			return;
		}
		const text = deps.getLastAssistantText();
		if (!text) {
			deps.showError("No agent messages to copy yet.");
			return;
		}
		try {
			await copyToClipboard(text);
			deps.showStatus("Copied last agent message to clipboard");
		} catch (error) {
			deps.showError(error instanceof Error ? error.message : String(error));
		}
	}

	open(deps: TranscriptCopyControllerDeps): void {
		if (this.active) return;
		const view = new TranscriptCopyView({
			getLines: deps.getTranscriptLines,
			getTerminalRows: () => deps.ui.terminal.rows,
			onCopy: async (text, lineCount) => {
				try {
					await copyToClipboard(text);
					deps.showStatus(`Copied ${lineCount} line${lineCount === 1 ? "" : "s"} to clipboard`);
				} catch {
					deps.showStatus("Clipboard copy failed");
				}
			},
			onClose: () => this.close(deps.ui, deps.getRestoreFocus()),
			requestRender: () => deps.ui.requestRender(),
			writeTerminal: (seq) => deps.ui.terminal.write(seq),
		});
		const handle = deps.ui.showOverlay(view, {
			anchor: "top-left",
			row: 0,
			col: 0,
			width: "100%",
			maxHeight: "100%",
		});
		this.active = { view, handle };
		view.activate();
		deps.ui.requestRender();
	}

	close(ui?: TUI, restoreFocus?: Component): void {
		const current = this.active;
		this.active = undefined;
		if (!current) return;
		current.view.dispose();
		current.handle.hide();
		if (ui && restoreFocus) ui.setFocus(restoreFocus);
		ui?.requestRender();
	}
}
