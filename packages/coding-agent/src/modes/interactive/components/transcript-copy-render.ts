import { getKeybindings, matchesKey, visibleWidth } from "omk-tui";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";
import {
	type CopyRange,
	type CopyViewportMetrics,
	fillOpaqueRow,
	renderHighlightedBodyRow,
} from "./transcript-copy-model.ts";

export type CopyKeyAction =
	| { readonly kind: "close" }
	| { readonly kind: "copy" }
	| { readonly kind: "move"; readonly delta: number }
	| { readonly kind: "toggle_visual" }
	| { readonly kind: "select_all" };

export function resolveCopyKeyAction(
	data: string,
	bodyRows: number,
	lineCount: number,
	hasSelection = false,
): CopyKeyAction | undefined {
	const kb = getKeybindings();
	if (hasSelection && kb.matches(data, "tui.input.copy")) return { kind: "copy" };
	if (kb.matches(data, "tui.select.cancel") || data === "q") return { kind: "close" };
	if (kb.matches(data, "tui.select.confirm") || data === "y") {
		return { kind: "copy" };
	}
	const page = Math.max(1, bodyRows - 1);
	if (kb.matches(data, "tui.select.down") || data === "j") return { kind: "move", delta: 1 };
	if (kb.matches(data, "tui.select.up") || data === "k") return { kind: "move", delta: -1 };
	if (kb.matches(data, "tui.select.pageDown") || matchesKey(data, "ctrl+d")) return { kind: "move", delta: page };
	if (kb.matches(data, "tui.select.pageUp") || matchesKey(data, "ctrl+u")) return { kind: "move", delta: -page };
	if (data === "g" || matchesKey(data, "home")) return { kind: "move", delta: -lineCount };
	if (data === "G" || matchesKey(data, "end")) return { kind: "move", delta: lineCount };
	if (data === " " || data === "v") return { kind: "toggle_visual" };
	if (data === "a") return { kind: "select_all" };
	return undefined;
}

export interface CopyFrameInput {
	readonly rawLines: readonly string[];
	readonly plainLines: readonly string[];
	readonly viewport: CopyViewportMetrics;
	readonly scrollOffset: number;
	readonly range: CopyRange | null;
	readonly cursorLine: number | null;
	readonly statusMessage: string | null;
	readonly width: number;
}

/** Render a full-viewport opaque copy frame whose rows never overlap or expose the prompt editor. */
export function renderTranscriptCopyFrame(input: CopyFrameInput): string[] {
	const { rawLines, plainLines, viewport, scrollOffset, range, cursorLine, statusMessage, width } = input;
	const w = Math.max(10, Math.floor(width));
	const total = plainLines.length;
	const startNum = total === 0 ? 0 : scrollOffset + 1;
	const endNum = Math.min(total, scrollOffset + viewport.bodyRows);
	const headerLeft = theme.bold(theme.fg("accent", "BODY COPY"));
	const headerRight = theme.fg("dim", `${startNum}-${endNum}/${total}`);
	const gap = " ".repeat(Math.max(1, w - visibleWidth(headerLeft) - visibleWidth(headerRight) - 2));
	const rule = theme.fg("borderMuted", "─".repeat(w));

	const rows: string[] = [fillOpaqueRow(` ${headerLeft}${gap}${headerRight}`, w), fillOpaqueRow(rule, w)];
	for (let i = 0; i < viewport.bodyRows; i++) {
		const idx = scrollOffset + i;
		if (idx < total) {
			rows.push(renderHighlightedBodyRow(rawLines[idx] ?? "", plainLines[idx] ?? "", idx, range, cursorLine, w));
		} else {
			rows.push(fillOpaqueRow("", w));
		}
	}

	const footerText =
		statusMessage !== null
			? theme.fg("accent", ` ${statusMessage} · `) + keyHint("tui.select.cancel", "close")
			: ` drag to select/scroll · Space range · y/Enter copy · a all · ${keyHint("tui.select.cancel", "close")}`;
	rows.push(fillOpaqueRow(rule, w), fillOpaqueRow(theme.fg("muted", footerText), w));
	return rows.slice(0, viewport.totalRows);
}
