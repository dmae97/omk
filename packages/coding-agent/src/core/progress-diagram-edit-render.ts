/**
 * Compact edit diff hunk-card renderer for collapsed ToolExecutionComponent previews.
 */

import { isProgressDiagramEnabled, type ProgressDiagramTheme, summarizeDiffText } from "./progress-diagram.ts";
import { progressColorizer, renderDiffBar } from "./progress-diagram-diff.ts";

const COMPACT_EDIT_DIFF_LINE_THRESHOLD = 12;

export function formatCompactDiffDiagram(
	diffText: string,
	options: { readonly maxHunks?: number; readonly theme?: ProgressDiagramTheme } = {},
): string {
	const stat = summarizeDiffText(diffText);
	const fg = progressColorizer(options.theme);
	const maxHunks = options.maxHunks ?? 6;
	const shown = stat.hunks.slice(0, maxHunks);
	const lines: string[] = [];
	for (let i = 0; i < shown.length; i += 1) {
		const hunk = shown[i]!;
		const isLast = i === shown.length - 1 && stat.hunks.length <= maxHunks;
		const edge = fg("borderMuted", isLast ? "└─▶" : "├─▶");
		const loc = fg("muted", (hunk.line !== null ? `@L${hunk.line}` : "@hunk").padEnd(6));
		const rawDelta = `+${hunk.added} -${hunk.removed}`;
		const pad = " ".repeat(Math.max(0, 8 - rawDelta.length));
		const delta = `${fg("success", `+${hunk.added}`)} ${fg("error", `-${hunk.removed}`)}${pad}`;
		lines.push(
			`${edge} ${fg("borderMuted", "[")}${fg("accent", "◉")} ${loc} ${delta} ${renderDiffBar(hunk.added, hunk.removed, 6, options.theme)}${fg("borderMuted", "]")}`,
		);
	}
	if (stat.hunks.length > maxHunks) {
		lines.push(`${fg("borderMuted", "└─▶")} ${fg("dim", `+${stat.hunks.length - maxHunks} more hunk(s)`)}`);
	}
	return lines.join("\n");
}

export function renderCompactEditDiffBody(
	diffText: string,
	expanded: boolean,
	expandHint: string,
	uiTheme?: ProgressDiagramTheme,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	if (expanded || !isProgressDiagramEnabled(env)) return undefined;
	const stat = summarizeDiffText(diffText);
	if (stat.totalLines <= COMPACT_EDIT_DIFF_LINE_THRESHOLD || stat.hunks.length === 0) return undefined;
	const fg = progressColorizer(uiTheme);
	return `${formatCompactDiffDiagram(diffText, { theme: uiTheme })}\n${fg("muted", `... (${stat.totalLines} diff lines,`)} ${expandHint})`;
}
