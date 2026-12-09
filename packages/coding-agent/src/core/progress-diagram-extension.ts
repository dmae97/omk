/**
 * Opt-in live prompt progress diagram extension (`OMK_PROGRESS_DIAGRAM=1|compact`).
 *
 * Mounts an optimistic statechart + visual file-diff tree immediately on prompt submit,
 * ticks elapsed time cleanly while active, reconciles or rolls back pending edits on
 * tool completion, exposes `/diagram`, and injects a cache-stable progress directive.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "./extensions/types.ts";
import {
	INITIAL_PROGRESS_STATE,
	type ProgressDiagramMode,
	type ProgressDiagramState,
	reduceProgressDiagram,
	resolveProgressDiagramMode,
} from "./progress-diagram.ts";
import { formatProgressWorkingMessage, renderProgressDiagramLines } from "./progress-diagram-render.ts";

export const PROGRESS_DIAGRAM_POLICY_MARKER = "<progress_diagram_policy>";
const WIDGET_KEY = "omk-progress-diagram";
const TICK_INTERVAL_MS = 350;
const STREAM_THROTTLE_MS = 200;

export const PROGRESS_DIAGRAM_POLICY_BLOCK = [
	PROGRESS_DIAGRAM_POLICY_MARKER,
	"- Do not narrate line-by-line git diffs or verbose change recaps in prose.",
	"- Summarize multi-step progress and touched files with a compact flow or tree diagram (`[STAGE] -> [STAGE]`, `file +N/-M`) plus observed verification exit results.",
	"- Follow Lauren Tan discipline: name the data shape first, put recurring fixes at API/type/boundary level, keep diffs minimal, and never claim completion before running the real check.",
	"</progress_diagram_policy>",
].join("\n");

export interface ProgressDiagramExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly now?: () => number;
	readonly tickMs?: number;
}

function readToolDiff(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const details = (result as { details?: unknown }).details;
	if (!details || typeof details !== "object") return undefined;
	const diff = (details as { diff?: unknown }).diff;
	return typeof diff === "string" && diff.length > 0 ? diff : undefined;
}

export function createProgressDiagramExtension(options: ProgressDiagramExtensionOptions = {}): ExtensionFactory {
	return (omk: ExtensionAPI) => {
		const env = options.env ?? process.env;
		const now = options.now ?? Date.now;
		const tickMs = options.tickMs ?? TICK_INTERVAL_MS;
		let mode: ProgressDiagramMode = resolveProgressDiagramMode(env);
		if (mode === "off") mode = "full";
		let state: ProgressDiagramState = INITIAL_PROGRESS_STATE;
		let running = false;
		let ticker: ReturnType<typeof setInterval> | undefined;
		let activeCtx: ExtensionContext | undefined;
		let lastStreamSyncMs = 0;
		const pendingInputs = new Map<string, Record<string, unknown> | undefined>();

		const stopTicker = (): void => {
			if (ticker !== undefined) {
				clearInterval(ticker);
				ticker = undefined;
			}
		};

		const syncUi = (ctx: ExtensionContext, isRunning: boolean): void => {
			if (!ctx.hasUI) return;
			if (mode === "off" || state.stage === "idle") {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
				if (!isRunning) ctx.ui.setWorkingMessage(undefined);
				return;
			}
			const lines = renderProgressDiagramLines(state, { mode, nowMs: now(), cwd: ctx.cwd, theme: ctx.ui.theme });
			ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "aboveEditor" });
			ctx.ui.setWorkingMessage(isRunning ? formatProgressWorkingMessage(state, ctx.cwd) : undefined);
		};

		const startTicker = (ctx: ExtensionContext): void => {
			activeCtx = ctx;
			if (!ctx.hasUI || mode === "off" || ticker !== undefined || tickMs <= 0) return;
			ticker = setInterval(() => {
				if (!running || !activeCtx) {
					stopTicker();
					return;
				}
				syncUi(activeCtx, true);
			}, tickMs);
			if (typeof ticker === "object" && "unref" in ticker) ticker.unref();
		};

		const beginOptimisticRun = (ctx: ExtensionContext, label?: string): void => {
			running = true;
			state = reduceProgressDiagram(state, { type: "prompt_submit", nowMs: now(), label });
			syncUi(ctx, true);
			startTicker(ctx);
		};

		omk.registerCommand("diagram", {
			description: "Toggle live prompt progress & diff diagram (full|compact|off|reset|status)",
			handler: async (args, ctx) => {
				const arg = args.trim().toLowerCase();
				if (arg === "full" || arg === "compact" || arg === "off") {
					mode = arg;
					if (mode === "off") stopTicker();
					else if (running) startTicker(ctx);
					syncUi(ctx, running);
					ctx.ui.notify(`Progress diagram mode: ${mode}.`, "info");
					return;
				}
				if (arg === "reset" || arg === "clear") {
					running = false;
					stopTicker();
					state = reduceProgressDiagram(state, { type: "reset" });
					pendingInputs.clear();
					syncUi(ctx, false);
					ctx.ui.notify("Progress diagram cleared.", "info");
					return;
				}
				if (arg === "status") {
					const lines = renderProgressDiagramLines(state, {
						mode: mode === "off" ? "full" : mode,
						nowMs: now(),
						cwd: ctx.cwd,
					});
					ctx.ui.notify(lines ? lines.join("\n") : `Progress diagram idle (mode=${mode}).`, "info");
					return;
				}
				mode = mode === "full" ? "compact" : mode === "compact" ? "off" : "full";
				if (mode === "off") stopTicker();
				else if (running) startTicker(ctx);
				syncUi(ctx, running);
				ctx.ui.notify(`Progress diagram mode: ${mode}.`, "info");
			},
		});

		omk.on("session_start", (_event, ctx) => {
			running = false;
			stopTicker();
			state = INITIAL_PROGRESS_STATE;
			pendingInputs.clear();
			syncUi(ctx, false);
		});

		omk.on("session_shutdown", () => {
			running = false;
			stopTicker();
			activeCtx = undefined;
		});

		omk.on("input", (event, ctx) => {
			if (mode === "off" || event.streamingBehavior === "followUp") return undefined;
			const trimmed = event.text.trim();
			if (!trimmed || trimmed.startsWith("/")) return undefined;
			beginOptimisticRun(ctx, trimmed.replace(/\s+/g, " ").slice(0, 36));
			return undefined;
		});

		omk.on("agent_start", (_event, ctx) => {
			if (mode === "off") return;
			if (!running || state.stage === "idle" || state.stage === "done" || state.stage === "error") {
				beginOptimisticRun(ctx);
			}
		});

		omk.on("before_agent_start", (event) => {
			if (mode === "off" || typeof event.systemPrompt !== "string") return undefined;
			if (event.systemPrompt.includes(PROGRESS_DIAGRAM_POLICY_MARKER)) return undefined;
			return { systemPrompt: `${event.systemPrompt}\n\n${PROGRESS_DIAGRAM_POLICY_BLOCK}` };
		});

		omk.on("turn_start", (_event, ctx) => {
			running = true;
			state = reduceProgressDiagram(state, { type: "turn_start", nowMs: now() });
			syncUi(ctx, true);
			startTicker(ctx);
		});

		omk.on("message_update", (event, ctx) => {
			if (mode === "off") return;
			const ae = event.assistantMessageEvent;
			const ts = now();
			if (ae.type === "toolcall_start" || ae.type === "toolcall_delta") {
				const block = ae.partial.content[ae.contentIndex];
				if (!block || block.type !== "toolCall" || typeof block.name !== "string") return;
				const prevTarget = state.activeTool?.target;
				const prevName = state.activeTool?.name;
				const input = block.arguments && typeof block.arguments === "object" ? block.arguments : undefined;
				state = reduceProgressDiagram(state, {
					type: "tool_stream_preview",
					toolName: block.name,
					input,
					nowMs: ts,
				});
				const changed = state.activeTool?.name !== prevName || state.activeTool?.target !== prevTarget;
				if (changed || ts - lastStreamSyncMs >= STREAM_THROTTLE_MS) {
					lastStreamSyncMs = ts;
					running = true;
					syncUi(ctx, true);
					startTicker(ctx);
				}
				return;
			}
			if (
				ae.type === "text_start" ||
				ae.type === "text_delta" ||
				ae.type === "thinking_start" ||
				ae.type === "thinking_delta"
			) {
				const kind = ae.type.startsWith("text_") ? "reply" : "thinking";
				const changed = state.streamActivity !== kind || (kind === "reply" && state.activeTool?.name === "think");
				if (!changed && ts - lastStreamSyncMs < STREAM_THROTTLE_MS) return;
				state = reduceProgressDiagram(state, { type: "stream_activity", kind, nowMs: ts });
				lastStreamSyncMs = ts;
				syncUi(ctx, running);
			}
		});

		omk.on("tool_execution_start", (event, ctx) => {
			running = true;
			const input =
				event.args && typeof event.args === "object" ? (event.args as Record<string, unknown>) : undefined;
			pendingInputs.set(event.toolCallId, input);
			state = reduceProgressDiagram(state, { type: "tool_start", toolName: event.toolName, input, nowMs: now() });
			syncUi(ctx, true);
			startTicker(ctx);
		});

		omk.on("tool_execution_end", (event, ctx) => {
			const input = pendingInputs.get(event.toolCallId);
			pendingInputs.delete(event.toolCallId);
			const writeContent = typeof input?.content === "string" ? input.content : undefined;
			state = reduceProgressDiagram(state, {
				type: "tool_end",
				toolName: event.toolName,
				input,
				isError: Boolean(event.isError),
				diffText: readToolDiff(event.result),
				writeContent,
				nowMs: now(),
			});
			syncUi(ctx, running);
		});

		omk.on("agent_end", (event, ctx) => {
			running = false;
			stopTicker();
			pendingInputs.clear();
			const hasError = event.messages.some(
				(m) => m.role === "assistant" && (m.stopReason === "error" || Boolean(m.errorMessage)),
			);
			state = reduceProgressDiagram(state, { type: "agent_end", hasError, nowMs: now() });
			syncUi(ctx, false);
		});
	};
}
