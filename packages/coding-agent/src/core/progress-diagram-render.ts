/**
 * Pure React Flow style terminal canvas renderers for live progress diagrams,
 * compact edit hunk cards, and single-line working indicator summaries.
 */

import { truncateToWidth } from "omk-tui";
import type { ProgressDiagramMode, ProgressDiagramState, ProgressDiagramTheme } from "./progress-diagram.ts";
import {
	formatEditHeaderDiffStat,
	formatProgressElapsed as formatElapsed,
	type ProgressThemeColor,
	progressColorizer,
	renderDiffBar,
	shortProgressPath as shortPath,
} from "./progress-diagram-diff.ts";

export { formatEditHeaderDiffStat, renderDiffBar };
export { formatCompactDiffDiagram, renderCompactEditDiffBody } from "./progress-diagram-edit-render.ts";

interface FlowNodeVisual {
	readonly color: ProgressThemeColor;
	readonly glyph: string;
	readonly label: string;
	readonly activeOrVisited: boolean;
}

const FLOW_STAGES: ReadonlyArray<{
	readonly id: "explore" | "shape" | "edit" | "verify" | "done";
	readonly label: string;
}> = [
	{ id: "explore", label: "READ" },
	{ id: "shape", label: "PLAN" },
	{ id: "edit", label: "EDIT" },
	{ id: "verify", label: "VRFY" },
	{ id: "done", label: "DONE" },
];

function resolveFlowNode(
	id: (typeof FLOW_STAGES)[number]["id"],
	label: string,
	state: ProgressDiagramState,
): FlowNodeVisual {
	const unverifiedDone = state.stage === "done" && state.files.length > 0 && state.verification.status !== "passed";
	if (id === "verify" && state.verification.status === "failed")
		return { color: "error", glyph: "✕", label, activeOrVisited: true };
	if (id === "verify" && state.verification.status === "passed")
		return { color: "success", glyph: "✓", label, activeOrVisited: true };
	if (id === "done" && state.stage === "error")
		return { color: "error", glyph: "✕", label: "ERR ", activeOrVisited: true };
	if (id === "done" && unverifiedDone) return { color: "warning", glyph: "!", label: "UNVR", activeOrVisited: true };
	if (id === "done" && state.stage === "done") return { color: "success", glyph: "✓", label, activeOrVisited: true };
	if (state.stage === id) return { color: "accent", glyph: "●", label, activeOrVisited: true };
	if (state.visitedStages.has(id)) return { color: "success", glyph: "✓", label, activeOrVisited: true };
	return { color: "dim", glyph: "○", label, activeOrVisited: false };
}

const FLOW_EDGE_FRAMES = ["━▶", "▸▶", "━▶", "═▶"] as const;
const PULSE_GLYPHS = ["●", "◉", "◎", "◉"] as const;

function renderReactFlowCanvasRows(
	state: ProgressDiagramState,
	fg: (color: ProgressThemeColor, text: string) => string,
	frame: number,
	isRunning: boolean,
): string[] {
	const pipe = fg("borderMuted", "│");
	const nodes = FLOW_STAGES.map((s) => resolveFlowNode(s.id, s.label, state));
	const activeIdx = isRunning ? FLOW_STAGES.findIndex((s) => s.id === state.stage) : -1;
	const edgeGlyph = FLOW_EDGE_FRAMES[frame % FLOW_EDGE_FRAMES.length]!;
	const replyPulse = isRunning && !state.activeTool && state.streamActivity === "reply";
	const top = nodes.map((n) => fg(n.color, "╭──────╮")).join("  ");
	const mid = nodes
		.map((n, i) => {
			const card = fg(n.color, `${i === 0 ? "│" : "┤"}${n.glyph} ${n.label}${i === nodes.length - 1 ? "│" : "├"}`);
			if (i === nodes.length - 1) return card;
			const next = nodes[i + 1]!;
			const isAnimated = (activeIdx > 0 && i + 1 === activeIdx) || (replyPulse && i === nodes.length - 2);
			const edge = isAnimated
				? fg("accent", edgeGlyph)
				: next.activeOrVisited
					? fg(next.color, "━▶")
					: fg("borderMuted", "┄▶");
			return `${card}${edge}`;
		})
		.join("");
	const bot = nodes.map((n, i) => fg(n.color, i === 2 && state.files.length > 0 ? "╰──┬───╯" : "╰──────╯")).join("  ");
	return [`${pipe} ${top}`, `${pipe} ${mid}`, `${pipe} ${bot}`];
}

export function renderProgressDiagramLines(
	state: ProgressDiagramState,
	options: {
		readonly mode?: Exclude<ProgressDiagramMode, "off">;
		readonly maxFiles?: number;
		readonly nowMs?: number;
		readonly cwd?: string;
		readonly theme?: ProgressDiagramTheme;
		readonly maxWidth?: number;
		readonly interruptHint?: string;
	} = {},
): string[] | undefined {
	if (state.stage === "idle") return undefined;
	const fg = progressColorizer(options.theme);
	const maxWidth = options.maxWidth;
	const rawMode = options.mode ?? "full";
	const mode = rawMode === "full" && maxWidth !== undefined && maxWidth < 50 ? "compact" : rawMode;
	const maxFiles = options.maxFiles ?? 4;
	const nowMs = options.nowMs ?? Date.now();
	const pipe = fg("borderMuted", "│");
	const totalAdd = state.files.reduce((sum, f) => sum + f.added + (f.pendingAdded ?? 0), 0);
	const totalRem = state.files.reduce((sum, f) => sum + f.removed + (f.pendingRemoved ?? 0), 0);
	const hasPending = state.files.some((f) => f.pending);
	const isRunning = state.stage !== "done" && state.stage !== "error";
	const frame =
		isRunning && state.startedAtMs > 0 && nowMs >= state.startedAtMs
			? Math.floor((nowMs - state.startedAtMs) / 350)
			: 0;
	const pulse = PULSE_GLYPHS[frame % PULSE_GLYPHS.length]!;
	const unverifiedDone = state.stage === "done" && state.files.length > 0 && state.verification.status !== "passed";
	const headStatus =
		state.stage === "error" || state.verification.status === "failed"
			? { glyph: "✕", color: "error" as const, tag: "ERROR" }
			: unverifiedDone
				? { glyph: "!", color: "warning" as const, tag: "UNVERIFIED" }
				: state.stage === "done"
					? {
							glyph: "✓",
							color: "success" as const,
							tag: state.verification.status === "passed" ? "VERIFIED" : "DONE",
						}
					: {
							glyph: pulse,
							color: "accent" as const,
							tag: state.activeTool?.streaming
								? state.stage.toUpperCase()
								: state.activeTool?.name === "think"
									? "THINK"
									: !state.activeTool && state.streamActivity === "reply"
										? "REPLY"
										: state.stage.toUpperCase(),
						};
	const diffChip =
		state.files.length > 0
			? ` ${fg("borderMuted", "·")} ${fg("muted", `Δ${state.files.length}`)} ${fg(hasPending ? "accent" : "success", `${hasPending ? "~" : ""}+${totalAdd}`)} ${fg(hasPending ? "dim" : "error", `-${totalRem}`)} ${renderDiffBar(totalAdd, totalRem, 6, options.theme)}`
			: "";
	const header = `${fg("borderMuted", "╭─")} ${fg(headStatus.color, headStatus.glyph)} ${fg("dim", `FLOW · ${headStatus.tag}`)} ${fg("borderMuted", "·")} ${fg("dim", formatElapsed(state.startedAtMs, nowMs))}${diffChip}`;
	const lines: string[] = [header];
	if (mode === "compact") {
		const tight = maxWidth !== undefined && maxWidth < 50;
		const nodes = FLOW_STAGES.map((s) => resolveFlowNode(s.id, s.label, state));
		const compact = nodes
			.map((n, i) => {
				const chip = fg(n.color, tight ? `[${n.glyph}${n.label.trim()}]` : `[${n.glyph} ${n.label.trim()}]`);
				if (i === nodes.length - 1) return chip;
				const next = nodes[i + 1]!;
				return `${chip}${next.activeOrVisited ? fg(next.color, tight ? "▶" : "━▶") : fg("borderMuted", tight ? "›" : "┄▶")}`;
			})
			.join("");
		lines.push(`${pipe} ${compact}`);
	} else {
		lines.push(...renderReactFlowCanvasRows(state, fg, frame, isRunning));
		if (state.files.length > 0) {
			const shown = state.files.slice(-maxFiles);
			const hidden = state.files.length - shown.length;
			const dots = fg("dim", "· · · ");
			for (let i = 0; i < shown.length; i += 1) {
				const file = shown[i]!;
				const edge = fg("borderMuted", i === shown.length - 1 && hidden === 0 ? "└─▶" : "├─▶");
				const fAdd = file.added + (file.pendingAdded ?? 0);
				const fRem = file.removed + (file.pendingRemoved ?? 0);
				const label = shortPath(file.path, options.cwd, 18).padEnd(18);
				const bar = renderDiffBar(fAdd, fRem, 6, options.theme);
				const card = file.pending
					? `${fg("accent", "[◌")} ${fg("accent", label)} ${fg("accent", `~+${fAdd}`)} ${fg("dim", `-${fRem}`)} ${bar}${fg("accent", "]")}`
					: `${fg("borderMuted", "[")}${fg("success", "◉")} ${fg("text", label)} ${fg("success", `+${fAdd}`)} ${fg("error", `-${fRem}`)} ${bar}${fg("borderMuted", "]")}`;
				lines.push(`${pipe} ${dots}${edge} ${card}`);
			}
			if (hidden > 0)
				lines.push(`${pipe} ${dots}${fg("borderMuted", "└─▶")} ${fg("dim", `+${hidden} more file(s)`)}`);
		}
	}
	const foot = fg("borderMuted", "╰─");
	const hintSuffix =
		isRunning && options.interruptHint ? ` ${fg("borderMuted", "·")} ${fg("dim", options.interruptHint)}` : "";
	if (state.activeTool) {
		const isThink = state.activeTool.name === "think";
		const targetCap = maxWidth !== undefined ? Math.max(10, Math.min(28, maxWidth - (hintSuffix ? 30 : 16))) : 28;
		const target = state.activeTool.target
			? ` ${isThink ? state.activeTool.target.slice(0, Math.min(36, targetCap)) : shortPath(state.activeTool.target, options.cwd, targetCap)}`
			: "";
		const verb = isThink
			? "thinking"
			: state.activeTool.streaming
				? `streaming ${state.activeTool.name}`
				: state.activeTool.name;
		lines.push(
			`${foot} ${fg("accent", state.activeTool.streaming ? "◌" : "▸")} ${fg("muted", `${verb}${target}`)}${hintSuffix}`,
		);
	} else if (isRunning) {
		lines.push(
			`${foot} ${fg("accent", "▸")} ${fg("muted", state.streamActivity === "reply" ? "streaming reply…" : "thinking next step…")}${hintSuffix}`,
		);
	} else if (state.verification.status === "passed") {
		lines.push(`${foot} ${fg("success", "✓")} ${fg("dim", `verify: ${state.verification.lastCommand ?? "passed"}`)}`);
	} else if (state.verification.status === "failed") {
		lines.push(
			`${foot} ${fg("error", "✕")} ${fg("error", `verify failed: ${state.verification.lastCommand ?? "check"}`)}`,
		);
	} else if (unverifiedDone) {
		lines.push(
			`${foot} ${fg("warning", "!")} ${fg("warning", `edited ${state.files.length} file(s) with no verification run`)}`,
		);
	} else {
		lines.push(`${foot}${fg("borderMuted", "────────────────────────────")}`);
	}
	return maxWidth !== undefined ? lines.map((line) => truncateToWidth(line, maxWidth, "…")) : lines;
}

export function formatProgressWorkingMessage(state: ProgressDiagramState, cwd?: string): string {
	const mark = (id: "explore" | "edit" | "verify") =>
		state.stage === id ? "●" : state.visitedStages.has(id) ? "✓" : "○";
	const chain = `[${mark("explore")} READ]━▶[${mark("edit")} EDIT]━▶[${mark("verify")} VRFY]`;
	const active = state.activeTool
		? ` ${state.activeTool.name}${state.activeTool.target ? ` ${shortPath(state.activeTool.target, cwd, 24)}` : ""}`
		: "";
	if (state.files.length === 0) return `${chain}${active || " working"}`;
	const add = state.files.reduce((s, f) => s + f.added + (f.pendingAdded ?? 0), 0);
	const rem = state.files.reduce((s, f) => s + f.removed + (f.pendingRemoved ?? 0), 0);
	const tilde = state.files.some((f) => f.pending) ? "~" : "";
	return `${chain}${active} (Δ${state.files.length} ${tilde}+${add}/-${rem})`;
}
