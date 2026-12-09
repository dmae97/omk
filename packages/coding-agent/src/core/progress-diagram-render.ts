/**
 * Pure React Flow style terminal canvas renderers for live progress diagrams,
 * compact edit hunk cards, and single-line working indicator summaries.
 */

import {
	isProgressDiagramEnabled,
	type ProgressDiagramMode,
	type ProgressDiagramState,
	type ProgressDiagramTheme,
	summarizeDiffText,
} from "./progress-diagram.ts";
import {
	formatEditHeaderDiffStat,
	formatProgressElapsed as formatElapsed,
	type ProgressThemeColor,
	progressColorizer,
	renderDiffBar,
	shortProgressPath as shortPath,
} from "./progress-diagram-diff.ts";

export { formatEditHeaderDiffStat, renderDiffBar };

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
	} = {},
): string[] | undefined {
	if (state.stage === "idle") return undefined;
	const fg = progressColorizer(options.theme);
	const mode = options.mode ?? "full";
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
					: state.activeTool?.streaming
						? { glyph: pulse, color: "accent" as const, tag: state.stage.toUpperCase() }
						: state.activeTool?.name === "think"
							? { glyph: pulse, color: "accent" as const, tag: "THINK" }
							: !state.activeTool && state.streamActivity === "reply"
								? { glyph: pulse, color: "accent" as const, tag: "REPLY" }
								: { glyph: pulse, color: "accent" as const, tag: state.stage.toUpperCase() };
	const diffChip =
		state.files.length > 0
			? ` ${fg("borderMuted", "·")} ${fg("muted", `Δ${state.files.length}`)} ${fg(hasPending ? "accent" : "success", `${hasPending ? "~" : ""}+${totalAdd}`)} ${fg(hasPending ? "dim" : "error", `-${totalRem}`)} ${renderDiffBar(totalAdd, totalRem, 6, options.theme)}`
			: "";
	const header = `${fg("borderMuted", "╭─")} ${fg(headStatus.color, headStatus.glyph)} ${fg("dim", `FLOW · ${headStatus.tag}`)} ${fg("borderMuted", "·")} ${fg("dim", formatElapsed(state.startedAtMs, nowMs))}${diffChip}`;
	const lines: string[] = [header];
	if (mode === "compact") {
		const nodes = FLOW_STAGES.map((s) => resolveFlowNode(s.id, s.label, state));
		const compact = nodes
			.map((n, i) => {
				const chip = fg(n.color, `[${n.glyph} ${n.label.trim()}]`);
				if (i === nodes.length - 1) return chip;
				const next = nodes[i + 1]!;
				return `${chip}${next.activeOrVisited ? fg(next.color, "━▶") : fg("borderMuted", "┄▶")}`;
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
	if (state.activeTool) {
		const isThink = state.activeTool.name === "think";
		const target = state.activeTool.target
			? ` ${isThink ? state.activeTool.target.slice(0, 36) : shortPath(state.activeTool.target, options.cwd, 28)}`
			: "";
		const glyph = state.activeTool.streaming ? "◌" : "▸";
		const verb = isThink
			? "thinking"
			: state.activeTool.streaming
				? `streaming ${state.activeTool.name}`
				: state.activeTool.name;
		lines.push(`${foot} ${fg("accent", glyph)} ${fg("muted", `${verb}${target}`)}`);
	} else if (isRunning) {
		const msg = state.streamActivity === "reply" ? "streaming reply…" : "thinking next step…";
		lines.push(`${foot} ${fg("accent", "▸")} ${fg("muted", msg)}`);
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
	return lines;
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
