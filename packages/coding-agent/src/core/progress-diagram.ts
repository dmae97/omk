/**
 * Pure optimistic state machine for live prompt progress diagrams.
 */

import {
	extractOptimisticFileOps,
	extractPatchFileOps,
	type FileDiffNode,
	markPendingFile,
	reconcileFileOps,
	rollbackPendingFile,
} from "./progress-diagram-diff.ts";

export {
	type DiffHunkSummary,
	type DiffStatSummary,
	type FileDiffNode,
	type ProgressDiagramTheme,
	summarizeDiffText,
} from "./progress-diagram-diff.ts";

export const PROGRESS_DIAGRAM_ENV = "OMK_PROGRESS_DIAGRAM";

export type ProgressDiagramMode = "off" | "compact" | "full";
export type ProgressStage = "idle" | "explore" | "shape" | "edit" | "verify" | "done" | "error";
export type VerificationStatus = "pending" | "running" | "passed" | "failed";
export type ProgressStreamActivity = "idle" | "thinking" | "reply";

export interface ProgressDiagramState {
	readonly stage: ProgressStage;
	readonly activeTool: {
		readonly name: string;
		readonly target?: string;
		readonly startedAtMs: number;
		readonly streaming?: boolean;
	} | null;
	readonly streamActivity: ProgressStreamActivity;
	readonly startedAtMs: number;
	readonly counts: { readonly read: number; readonly edit: number; readonly bash: number; readonly other: number };
	readonly files: readonly FileDiffNode[];
	readonly verification: {
		readonly status: VerificationStatus;
		readonly lastCommand?: string;
		readonly exitOk?: boolean;
	};
	readonly visitedStages: ReadonlySet<ProgressStage>;
	readonly errors: number;
}

export type ProgressDiagramEvent =
	| { readonly type: "prompt_submit"; readonly nowMs: number; readonly label?: string }
	| { readonly type: "turn_start"; readonly nowMs: number }
	| {
			readonly type: "stream_activity";
			readonly kind: Exclude<ProgressStreamActivity, "idle">;
			readonly nowMs: number;
	  }
	| {
			readonly type: "tool_stream_preview";
			readonly toolName: string;
			readonly input?: Record<string, unknown>;
			readonly nowMs: number;
	  }
	| {
			readonly type: "tool_start";
			readonly toolName: string;
			readonly input?: Record<string, unknown>;
			readonly nowMs: number;
	  }
	| {
			readonly type: "tool_end";
			readonly toolName: string;
			readonly input?: Record<string, unknown>;
			readonly isError: boolean;
			readonly diffText?: string;
			readonly writeContent?: string;
			readonly nowMs: number;
	  }
	| { readonly type: "agent_end"; readonly hasError: boolean; readonly nowMs: number }
	| { readonly type: "reset" };

const ENABLED_FULL_RE = /^(?:1|true|on|yes|enable|enabled|full)$/;
const EXPLORE_TOOLS = new Set(
	"read,grep,find,ls,diagnostics,symbol_search,project_report,module_report,read_symbol,read_enclosing,ctx_read,ctx_search,ctx_compose,ctx_glob,ctx_tree,ctx_callgraph".split(
		",",
	),
);
const SHAPE_TOOLS = new Set(["update_todo", "todo", "skill_plan", "skill_search", "adaptorch_route_topology"]);
const EDIT_TOOLS = new Set(
	"edit,write,replace,replace_match,insert,apply_patch,multi_edit,ctx_patch,edit_file,write_file".split(","),
);
const SHELL_TOOLS = new Set(["bash", "hypa_shell", "ctx_shell", "shell"]);
const VERIFY_CMD_RE =
	/\b(?:vitest|pytest|jest|mocha|playwright|tsc|tsgo|biome|eslint|ruff|pyright|mypy|clippy|check\.mjs|test\.sh)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|lint|typecheck|build|verify)\b|\b(?:cargo|go)\s+(?:test|check|clippy|build)\b/i;

export const INITIAL_PROGRESS_STATE: ProgressDiagramState = {
	stage: "idle",
	activeTool: null,
	streamActivity: "idle",
	startedAtMs: 0,
	counts: { read: 0, edit: 0, bash: 0, other: 0 },
	files: [],
	verification: { status: "pending" },
	visitedStages: new Set<ProgressStage>(),
	errors: 0,
};

export function resolveProgressDiagramMode(env: NodeJS.ProcessEnv = process.env): ProgressDiagramMode {
	const raw = env[PROGRESS_DIAGRAM_ENV]?.trim().toLowerCase();
	if (!raw) return "off";
	if (raw === "compact") return "compact";
	return ENABLED_FULL_RE.test(raw) ? "full" : "off";
}

export function isProgressDiagramEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return resolveProgressDiagramMode(env) !== "off";
}

function baseToolName(toolName: string): string {
	const lower = toolName.trim().toLowerCase();
	const idx = lower.lastIndexOf("__");
	return idx >= 0 ? lower.slice(idx + 2) : lower;
}

function extractTarget(base: string, input?: Record<string, unknown>): string | undefined {
	if (!input) return undefined;
	const candidate = input.path ?? input.file_path ?? input.command ?? input.pattern ?? input.query;
	if (typeof candidate !== "string") {
		if (base !== "apply_patch") return undefined;
		const ops = extractPatchFileOps(input);
		return ops.length === 1 ? ops[0]!.path : ops.length > 1 ? `${ops[0]!.path} (+${ops.length - 1})` : undefined;
	}
	const single = candidate.replace(/\s+/g, " ").trim();
	if (!single) return undefined;
	return SHELL_TOOLS.has(base) && single.length > 48 ? `${single.slice(0, 45)}...` : single;
}

export function classifyToolStage(
	toolName: string,
	input?: Record<string, unknown>,
): { readonly stage: "explore" | "shape" | "edit" | "verify"; readonly isVerify: boolean; readonly target?: string } {
	const base = baseToolName(toolName);
	const target = extractTarget(base, input);
	if (EDIT_TOOLS.has(base)) return { stage: "edit", isVerify: false, target };
	if (SHAPE_TOOLS.has(base)) return { stage: "shape", isVerify: false, target };
	if (SHELL_TOOLS.has(base)) {
		const cmd = typeof input?.command === "string" ? input.command : "";
		return VERIFY_CMD_RE.test(cmd)
			? { stage: "verify", isVerify: true, target }
			: { stage: "explore", isVerify: false, target };
	}
	return { stage: "explore", isVerify: false, target };
}

export function reduceProgressDiagram(state: ProgressDiagramState, event: ProgressDiagramEvent): ProgressDiagramState {
	if (event.type === "reset") return INITIAL_PROGRESS_STATE;
	if (event.type === "prompt_submit") {
		return {
			...INITIAL_PROGRESS_STATE,
			stage: "explore",
			streamActivity: "thinking",
			startedAtMs: event.nowMs,
			activeTool: { name: "think", ...(event.label ? { target: event.label } : {}), startedAtMs: event.nowMs },
			visitedStages: new Set<ProgressStage>(),
		};
	}
	if (event.type === "turn_start") {
		if (state.stage !== "idle" && state.stage !== "done" && state.stage !== "error") return state;
		return {
			...INITIAL_PROGRESS_STATE,
			stage: "explore",
			streamActivity: "thinking",
			startedAtMs: event.nowMs,
			visitedStages: new Set<ProgressStage>(),
		};
	}
	if (event.type === "stream_activity") {
		if (state.stage === "idle" || state.stage === "done" || state.stage === "error") return state;
		const clearThink = event.kind === "reply" && state.activeTool?.name === "think";
		return {
			...state,
			streamActivity: event.kind,
			...(clearThink ? { activeTool: null } : {}),
		};
	}
	if (event.type === "tool_stream_preview" || event.type === "tool_start") {
		const isPreview = event.type === "tool_stream_preview";
		const base = baseToolName(event.toolName);
		const c = classifyToolStage(event.toolName, event.input);
		let files = state.files;
		if (EDIT_TOOLS.has(base)) {
			for (const op of extractOptimisticFileOps(base, c.target, event.input)) {
				files = markPendingFile(files, op.path, op.added, op.removed, op.kind);
			}
		}
		const keepStart = isPreview && state.activeTool?.streaming && state.activeTool.name === base;
		return {
			...state,
			stage: c.stage,
			streamActivity: "thinking",
			startedAtMs: state.startedAtMs || event.nowMs,
			activeTool: {
				name: base,
				target: c.target,
				startedAtMs: keepStart ? state.activeTool!.startedAtMs : event.nowMs,
				...(isPreview ? { streaming: true } : {}),
			},
			files,
			verification: c.isVerify ? { status: "running", lastCommand: c.target } : state.verification,
		};
	}
	if (event.type === "tool_end") {
		const base = baseToolName(event.toolName);
		const c = classifyToolStage(event.toolName, event.input);
		const isEdit = EDIT_TOOLS.has(base);
		const isShell = SHELL_TOOLS.has(base);
		const isRead = !isEdit && !isShell && EXPLORE_TOOLS.has(base);
		const counts = {
			read: state.counts.read + (isRead ? 1 : 0),
			edit: state.counts.edit + (isEdit ? 1 : 0),
			bash: state.counts.bash + (isShell ? 1 : 0),
			other: state.counts.other + (!isEdit && !isShell && !isRead ? 1 : 0),
		};
		let files = state.files;
		let verification = state.verification;
		if (isEdit) {
			const ops = extractOptimisticFileOps(base, c.target, event.input);
			files = reconcileFileOps(files, ops, event.isError, event.diffText, event.writeContent);
			if (!event.isError && ops.length > 0 && verification.status === "passed") {
				verification = { status: "pending", lastCommand: verification.lastCommand };
			}
		}
		if (c.isVerify)
			verification = {
				status: event.isError ? "failed" : "passed",
				lastCommand: c.target ?? verification.lastCommand,
				exitOk: !event.isError,
			};
		return {
			...state,
			counts,
			files,
			verification,
			visitedStages: event.isError ? state.visitedStages : new Set(state.visitedStages).add(c.stage),
			activeTool: null,
			streamActivity: "thinking",
			errors: state.errors + (event.isError ? 1 : 0),
		};
	}
	const finalStage: ProgressStage = event.hasError ? "error" : "done";
	return {
		...state,
		stage: finalStage,
		activeTool: null,
		streamActivity: "idle",
		files: rollbackPendingFile(state.files),
		visitedStages: new Set(state.visitedStages).add(finalStage),
	};
}
