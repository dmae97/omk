import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container, type Terminal, Text, TUI, visibleWidth } from "omk-tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import {
	classifyToolStage,
	INITIAL_PROGRESS_STATE,
	isProgressDiagramEnabled,
	reduceProgressDiagram,
	resolveProgressDiagramMode,
	summarizeDiffText,
} from "../src/core/progress-diagram.ts";
import {
	createProgressDiagramExtension,
	PROGRESS_DIAGRAM_POLICY_MARKER,
} from "../src/core/progress-diagram-extension.ts";
import {
	formatCompactDiffDiagram,
	formatEditHeaderDiffStat,
	formatProgressWorkingMessage,
	renderCompactEditDiffBody,
	renderDiffBar,
	renderProgressDiagramLines,
} from "../src/core/progress-diagram-render.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";
import { computeEditsDiff } from "../src/core/tools/edit-diff.ts";
import { OmkStatusHeaderComponent } from "../src/modes/interactive/components/omk-status-header.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { renderWidgetPair } from "../src/modes/interactive/components/widget-container.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { createInteractiveWorkingLoader } from "../src/modes/interactive/working-spinner.ts";

class StubTerminal implements Terminal {
	columns = 100;
	rows = 30;
	kittyProtocolActive = true;
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(): void {}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
}

const tempDirs: string[] = [];

beforeAll(() => {
	initTheme("dark");
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("progress-diagram domain state machine and diff helpers", () => {
	it("parses OMK and unified diffs, renders proportional bars, and formats compact hunk diagrams", () => {
		const omkDiff = [
			" 10 const a = 1;",
			"-11 const b = 2;",
			"+11 const b = 3;",
			"+12 const c = 4;",
			"    ...",
			"-40 oldCall();",
			"+40 newCall();",
		].join("\n");
		const stat = summarizeDiffText(omkDiff);
		expect(stat.added).toBe(3);
		expect(stat.removed).toBe(2);
		expect(stat.hunks).toEqual([
			{ line: 11, added: 2, removed: 1 },
			{ line: 40, added: 1, removed: 1 },
		]);
		expect(renderDiffBar(3, 2, 6)).toBe("▓▓▓▓▒▒");
		expect(renderDiffBar(100, 1, 6)).toBe("▓▓▓▓▓▒");
		expect(renderDiffBar(0, 0, 4)).toBe("░░░░");

		const compact = formatCompactDiffDiagram(omkDiff);
		expect(compact).toContain("├─▶ [◉ @L11");
		expect(compact).toContain("└─▶ [◉ @L40");
		expect(formatEditHeaderDiffStat(omkDiff)).toContain("+3 -2 ▓▓▓▓▒▒ (2h)");
	});

	it("resolves env modes safely and stays off by default (G0 parity)", () => {
		expect(resolveProgressDiagramMode({})).toBe("off");
		expect(isProgressDiagramEnabled({})).toBe(false);
		expect(resolveProgressDiagramMode({ OMK_PROGRESS_DIAGRAM: "1" })).toBe("full");
		expect(resolveProgressDiagramMode({ OMK_PROGRESS_DIAGRAM: "compact" })).toBe("compact");
		expect(resolveProgressDiagramMode({ OMK_PROGRESS_DIAGRAM: "0" })).toBe("off");
	});

	it("tracks stage progression, invalidates stale verification after a subsequent edit, and flags unverified completion", () => {
		expect(renderProgressDiagramLines(INITIAL_PROGRESS_STATE)).toBeUndefined();
		expect(classifyToolStage("read", { path: "a.ts" }).stage).toBe("explore");
		expect(classifyToolStage("update_todo", {}).stage).toBe("shape");
		expect(classifyToolStage("edit", { path: "a.ts" }).stage).toBe("edit");
		expect(classifyToolStage("bash", { command: "npm run check" })).toMatchObject({
			stage: "verify",
			isVerify: true,
		});
		expect(classifyToolStage("bash", { command: "git status" })).toMatchObject({ stage: "explore", isVerify: false });

		let state = reduceProgressDiagram(INITIAL_PROGRESS_STATE, { type: "turn_start", nowMs: 1000 });
		state = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "read",
			input: { path: "/repo/a.ts" },
			nowMs: 1200,
		});
		state = reduceProgressDiagram(state, {
			type: "tool_end",
			toolName: "read",
			input: { path: "/repo/a.ts" },
			isError: false,
			nowMs: 1300,
		});
		state = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "edit",
			input: { path: "/repo/a.ts" },
			nowMs: 2000,
		});
		state = reduceProgressDiagram(state, {
			type: "tool_end",
			toolName: "edit",
			input: { path: "/repo/a.ts" },
			isError: false,
			diffText: "-1 a\n+1 b\n+2 c",
			nowMs: 2200,
		});
		expect(formatProgressWorkingMessage(state, "/repo")).toContain("Δ1 +2/-1");

		state = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "bash",
			input: { command: "npm test" },
			nowMs: 3000,
		});
		state = reduceProgressDiagram(state, {
			type: "tool_end",
			toolName: "bash",
			input: { command: "npm test" },
			isError: false,
			nowMs: 4000,
		});
		expect(state.verification.status).toBe("passed");

		// A later edit must invalidate the prior green verification until re-verified.
		state = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "edit",
			input: { path: "/repo/b.ts" },
			nowMs: 5000,
		});
		state = reduceProgressDiagram(state, {
			type: "tool_end",
			toolName: "edit",
			input: { path: "/repo/b.ts" },
			isError: false,
			diffText: "+1 extra",
			nowMs: 5100,
		});
		expect(state.verification.status).toBe("pending");

		const settledUnverified = reduceProgressDiagram(state, { type: "agent_end", hasError: false, nowMs: 6000 });
		const unverifiedLines = renderProgressDiagramLines(settledUnverified, { nowMs: 6000, cwd: "/repo" })!.join("\n");
		expect(unverifiedLines).toContain("FLOW · UNVERIFIED");
		expect(unverifiedLines).toContain("┤! UNVR│");
		expect(unverifiedLines).toContain("╰──┬───╯");
		expect(unverifiedLines).toContain("├─▶ [◉ a.ts");
		expect(unverifiedLines).toContain("└─▶ [◉ b.ts");
		expect(unverifiedLines).toContain("edited 2 file(s) with no verification run");

		// Running verification after the final edit yields VERIFIED.
		let verified = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "bash",
			input: { command: "vitest --run" },
			nowMs: 7000,
		});
		verified = reduceProgressDiagram(verified, {
			type: "tool_end",
			toolName: "bash",
			input: { command: "vitest --run" },
			isError: false,
			nowMs: 8000,
		});
		verified = reduceProgressDiagram(verified, { type: "agent_end", hasError: false, nowMs: 8100 });
		const verifiedLines = renderProgressDiagramLines(verified, { nowMs: 8100, cwd: "/repo" })!.join("\n");
		expect(verifiedLines).toContain("FLOW · VERIFIED");
		expect(verifiedLines).toContain("┤✓ VRFY├━▶┤✓ DONE│");
		expect(verifiedLines).toContain("verify: vitest --run");
	});
});

describe("progress-diagram extension and edit compact diagram mode", () => {
	it("owns working visibility without colliding with Working, injects idempotent policy, and handles /diagram commands", async () => {
		const runtime = createExtensionRuntime();
		const widgets = new Map<string, string[] | undefined>();
		const workingMessages: Array<string | undefined> = [];
		const workingVisibility: boolean[] = [];
		const notes: string[] = [];
		let clock = 10_000;
		const ctx = {
			cwd: "/repo",
			hasUI: true,
			ui: {
				setWidget: (key: string, lines: string[] | undefined) => {
					if (typeof lines !== "function") widgets.set(key, lines);
				},
				setWorkingMessage: (msg?: string) => workingMessages.push(msg),
				setWorkingVisible: (visible: boolean) => workingVisibility.push(visible),
				notify: (msg: string) => notes.push(msg),
				theme: { fg: (_c: string, t: string) => t },
			},
		};
		const ext = await loadExtensionFromFactory(
			createProgressDiagramExtension({ env: { OMK_PROGRESS_DIAGRAM: "1" }, now: () => clock }),
			"/repo",
			createEventBus(),
			runtime,
			"<opt-in:progress-diagram>",
		);
		const fire = async (name: string, ev: unknown) => {
			let out: unknown;
			for (const h of ext.handlers.get(name) ?? []) out = await h(ev as never, ctx as never);
			return out;
		};

		await fire("session_start", { reason: "startup" });
		expect(workingVisibility.at(-1)).toBe(false);
		const firstPrompt = (await fire("before_agent_start", { prompt: "fix bug", systemPrompt: "BASE" })) as {
			systemPrompt: string;
		};
		expect(firstPrompt.systemPrompt).toContain(PROGRESS_DIAGRAM_POLICY_MARKER);
		expect(
			await fire("before_agent_start", { prompt: "again", systemPrompt: firstPrompt.systemPrompt }),
		).toBeUndefined();

		await fire("turn_start", {});
		clock += 2000;
		await fire("tool_execution_start", { toolCallId: "t1", toolName: "edit", args: { path: "/repo/calc.ts" } });
		// Diagram owns working display; never duplicate a flow bar into the built-in Working loader.
		expect(workingVisibility.at(-1)).toBe(false);
		expect(workingMessages.every((msg) => msg === undefined)).toBe(true);
		expect(widgets.get("omk-progress-diagram")?.join("\n")).toContain("esc interrupt");
		await fire("tool_execution_end", {
			toolCallId: "t1",
			toolName: "edit",
			isError: false,
			result: { details: { diff: "-1 a\n+1 b" } },
		});
		expect(widgets.get("omk-progress-diagram")?.join("\n")).toContain("calc.ts");

		// Toggling /diagram off mid-turn immediately hands Working visibility back to the host.
		await ext.commands.get("diagram")!.handler("off", ctx as never);
		expect(workingVisibility.at(-1)).toBe(true);
		expect(widgets.get("omk-progress-diagram")).toBeUndefined();

		// Toggling /diagram reset mid-turn also hands Working back cleanly so progress is never hidden.
		await ext.commands.get("diagram")!.handler("reset", ctx as never);
		expect(workingVisibility.at(-1)).toBe(true);
		expect(widgets.get("omk-progress-diagram")).toBeUndefined();

		// Re-enabling mid-turn hides Working again and remounts the live diagram.
		await ext.commands.get("diagram")!.handler("full", ctx as never);
		expect(workingVisibility.at(-1)).toBe(false);
		expect(widgets.get("omk-progress-diagram")?.join("\n")).toContain("FLOW");

		await fire("tool_execution_start", { toolCallId: "t2", toolName: "edit", args: { path: "/repo/calc.ts" } });
		await fire("tool_execution_end", {
			toolCallId: "t2",
			toolName: "edit",
			isError: false,
			result: { details: { diff: "-1 a\n+1 b" } },
		});
		expect(widgets.get("omk-progress-diagram")?.join("\n")).toContain("calc.ts");

		await fire("agent_end", { messages: [] });
		expect(widgets.get("omk-progress-diagram")?.join("\n")).not.toContain("esc interrupt");

		await ext.commands.get("diagram")!.handler("compact", ctx as never);
		expect(notes.at(-1)).toContain("compact");
		expect(widgets.get("omk-progress-diagram")?.join("\n")).not.toContain("└─ calc.ts");

		await ext.commands.get("diagram")!.handler("off", ctx as never);
		expect(workingVisibility.at(-1)).toBe(true);
		expect(widgets.get("omk-progress-diagram")).toBeUndefined();
		expect(await fire("before_agent_start", { prompt: "off", systemPrompt: "BASE" })).toBeUndefined();
	});

	it("collapses large edit diffs to visual hunk diagrams when OMK_PROGRESS_DIAGRAM=1 until expanded", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omk-edit-diagram-"));
		tempDirs.push(dir);
		const filePath = join(dir, "sample.ts");
		await writeFile(filePath, `${Array.from({ length: 120 }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`);
		const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
		const edits = [10, 40, 80, 100].map((n) => ({
			oldText: `${lines[n - 1]}\n${lines[n]}\n${lines[n + 1]}`,
			newText: `${lines[n - 1]}\n${lines[n]} // updated\n${lines[n + 1]}`,
		}));
		const diff = await computeEditsDiff(filePath, edits, dir);
		if ("error" in diff) throw new Error(diff.error);

		// Helper contract: off by default, compact diagram when OMK_PROGRESS_DIAGRAM=1 and collapsed.
		expect(renderCompactEditDiffBody(diff.diff, false, "ctrl+o", undefined, {})).toBeUndefined();
		const compactBody = renderCompactEditDiffBody(diff.diff, false, "ctrl+o", undefined, {
			OMK_PROGRESS_DIAGRAM: "1",
		});
		expect(compactBody).toContain("@L");
		expect(compactBody).toContain("diff lines");

		// Live ToolExecutionComponent integration with OMK_PROGRESS_DIAGRAM=1.
		vi.stubEnv("OMK_PROGRESS_DIAGRAM", "1");
		const tui = new TUI(new StubTerminal());
		const component = new ToolExecutionComponent(
			"edit",
			"call-diagram-1",
			{ path: filePath, edits },
			{},
			createEditToolDefinition(dir),
			tui,
			dir,
		);
		component.updateResult({ content: [{ type: "text", text: "ok" }], details: diff, isError: false }, false);
		const collapsedRender = component.render(100).join("\n");
		expect(collapsedRender).toContain("+4");
		expect(collapsedRender).toContain("-4");
		expect(collapsedRender).toContain("(4h)");
		expect(collapsedRender).toContain("diff lines");
		expect(collapsedRender).not.toContain("// updated");

		component.setExpanded(true);
		const expandedRender = component.render(100).join("\n");
		expect(expandedRender).toContain("// updated");
	});

	it("projects optimistic pending edits, reconciles on success, rolls back cleanly on error, and handles Windows paths + NO_COLOR", () => {
		let state = reduceProgressDiagram(INITIAL_PROGRESS_STATE, {
			type: "prompt_submit",
			nowMs: 1000,
			label: "fix parser",
		});
		const thinkLines = renderProgressDiagramLines(state, { nowMs: 1000, cwd: "C:\\Repo" })!.join("\n");
		expect(thinkLines).toContain("FLOW · THINK");
		expect(thinkLines).toContain("thinking fix parser");

		// Optimistic edit on a new file shows pending marker (~+2 -1) before tool_end.
		state = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "edit",
			input: { path: "c:\\repo\\src\\a.ts", oldText: "old", newText: "new1\nnew2" },
			nowMs: 1500,
		});
		expect(state.files[0]?.pending).toBe(true);
		const pendingLines = renderProgressDiagramLines(state, { nowMs: 1500, cwd: "C:\\Repo" })!.join("\n");
		expect(pendingLines).toContain("└─▶ [◌ src/a.ts");
		expect(pendingLines).toContain("~+2 -1");

		// Runtime error rolls back the brand-new optimistic file completely (no ghost edit).
		state = reduceProgressDiagram(state, {
			type: "tool_end",
			toolName: "edit",
			input: { path: "c:\\repo\\src\\a.ts" },
			isError: true,
			nowMs: 1600,
		});
		expect(state.files).toEqual([]);

		// Commit edit #1, then fail edit #2 on the same file: must preserve exact committed #1 counts.
		state = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "edit",
			input: { path: "C:\\Repo\\src\\a.ts", oldText: "a", newText: "b" },
			nowMs: 2000,
		});
		state = reduceProgressDiagram(state, {
			type: "tool_end",
			toolName: "edit",
			input: { path: "C:\\Repo\\src\\a.ts" },
			isError: false,
			diffText: "-1 a\n+1 b\n+2 c",
			nowMs: 2100,
		});
		expect(state.files).toEqual([{ path: "C:\\Repo\\src\\a.ts", added: 2, removed: 1, edits: 1, kind: "edit" }]);

		state = reduceProgressDiagram(state, {
			type: "tool_start",
			toolName: "edit",
			input: { path: "C:\\Repo\\src\\a.ts", oldText: "x", newText: "y\nz\nw" },
			nowMs: 2500,
		});
		expect(state.files[0]?.pending).toBe(true);
		state = reduceProgressDiagram(state, {
			type: "tool_end",
			toolName: "edit",
			input: { path: "C:\\Repo\\src\\a.ts" },
			isError: true,
			nowMs: 2600,
		});
		expect(state.files).toEqual([{ path: "C:\\Repo\\src\\a.ts", added: 2, removed: 1, edits: 1, kind: "edit" }]);

		// NO_COLOR suppresses ANSI escapes even with a colorizing theme.
		vi.stubEnv("NO_COLOR", "1");
		const plain = renderProgressDiagramLines(state, {
			nowMs: 3000,
			cwd: "C:\\Repo",
			theme: { fg: (_c, t) => `\u001b[32m${t}\u001b[39m` },
		})!.join("\n");
		expect(plain).not.toContain("\u001b");
		expect(plain).toContain("src/a.ts");
	});

	it("starts optimistic UI on user input immediately, ticks elapsed seconds, stops ticker on shutdown, and rolls back edit.ts preview on runtime error", async () => {
		vi.useFakeTimers();
		try {
			const runtime = createExtensionRuntime();
			const widgets: Array<string[] | undefined> = [];
			let clock = 1000;
			const ctx = {
				cwd: "/repo",
				hasUI: true,
				ui: {
					setWidget: (_key: string, lines: string[] | undefined) => {
						if (typeof lines !== "function") widgets.push(lines);
					},
					setWorkingVisible: () => {},
					setWorkingMessage: () => {},
					notify: () => {},
					theme: { fg: (_c: string, t: string) => t },
				},
			};
			const ext = await loadExtensionFromFactory(
				createProgressDiagramExtension({ env: { OMK_PROGRESS_DIAGRAM: "1" }, now: () => clock, tickMs: 1000 }),
				"/repo",
				createEventBus(),
				runtime,
				"<opt-in:progress-diagram>",
			);
			const fire = async (name: string, ev: unknown) => {
				for (const h of ext.handlers.get(name) ?? []) await h(ev as never, ctx as never);
			};

			await fire("session_start", { reason: "startup" });
			// Slash commands must not trigger an optimistic prompt run.
			await fire("input", { text: "/diagram status", source: "interactive" });
			expect(widgets.at(-1)).toBeUndefined();

			// Real prompt input immediately mounts optimistic THINK diagram before turn_start.
			await fire("input", { text: "Fix math bug", source: "interactive" });
			expect(widgets.at(-1)?.join("\n")).toContain("FLOW · THINK · 0s");

			clock += 2000;
			vi.advanceTimersByTime(1000);
			expect(widgets.at(-1)?.join("\n")).toContain("FLOW · THINK · 2s");

			await fire("agent_end", { messages: [] });
			const countAfterEnd = widgets.length;
			clock += 3000;
			vi.advanceTimersByTime(3000);
			expect(widgets.length).toBe(countAfterEnd);
			await fire("session_shutdown", { reason: "quit" });
		} finally {
			vi.useRealTimers();
		}

		// edit.ts optimistic green preview must roll back cleanly when runtime execution fails.
		const dir = await mkdtemp(join(tmpdir(), "omk-edit-rollback-"));
		tempDirs.push(dir);
		const filePath = join(dir, "guard.ts");
		await writeFile(filePath, "export const x = 1;\n");
		const tui = new TUI(new StubTerminal());
		const component = new ToolExecutionComponent(
			"edit",
			"call-rollback-1",
			{ path: filePath, oldText: "x = 1", newText: "x = 2" },
			{},
			createEditToolDefinition(dir),
			tui,
			dir,
		);
		component.setArgsComplete();
		await new Promise((r) => setTimeout(r, 25));
		const optimistic = component.render(100).join("\n");
		expect(optimistic).toContain("+1");
		expect(optimistic).toContain("x = 2");

		component.updateResult(
			{ content: [{ type: "text", text: "Refusing to overwrite guard.ts: stale guard" }], isError: true },
			false,
		);
		const rolledBack = component.render(100).join("\n");
		expect(rolledBack).toContain("Refusing to overwrite guard.ts: stale guard");
		expect(rolledBack).not.toContain("+1");
		expect(rolledBack).not.toContain("x = 2");
	});

	it("previews streaming tool calls before execution, pulses animated edges, stays alive between tools, and rolls back aborted previews", async () => {
		const runtime = createExtensionRuntime();
		const widgets: Array<string[] | undefined> = [];
		let clock = 50_000;
		const ctx = {
			cwd: "/repo",
			hasUI: true,
			ui: {
				setWidget: (_key: string, lines: string[] | undefined) => {
					if (typeof lines !== "function") widgets.push(lines);
				},
				setWorkingVisible: () => {},
				setWorkingMessage: () => {},
				notify: () => {},
				theme: { fg: (_c: string, t: string) => t },
			},
		};
		const ext = await loadExtensionFromFactory(
			createProgressDiagramExtension({ env: { OMK_PROGRESS_DIAGRAM: "1" }, now: () => clock, tickMs: 0 }),
			"/repo",
			createEventBus(),
			runtime,
			"<opt-in:progress-diagram>",
		);
		const fire = async (name: string, ev: unknown) => {
			for (const h of ext.handlers.get(name) ?? []) await h(ev as never, ctx as never);
		};

		await fire("session_start", { reason: "startup" });
		await fire("input", { text: "Update parser", source: "interactive" });

		// Streaming toolcall_delta arrives before tool_execution_start and mounts idempotent pending file preview.
		clock += 350;
		await fire("message_update", {
			message: {},
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: {
					content: [
						{
							type: "toolCall",
							id: "c1",
							name: "edit",
							arguments: { path: "/repo/parser.ts", oldText: "a", newText: "b\nc" },
						},
					],
				},
			},
		});
		const preview1 = widgets.at(-1)!.join("\n");
		expect(preview1).toContain("streaming edit parser.ts");
		expect(preview1).toContain("[◌ parser.ts");
		expect(preview1).toContain("~+2");
		expect(preview1).toContain("▸▶");

		// Repeated toolcall_delta updates replace the in-flight estimate instead of double-counting.
		clock += 350;
		await fire("message_update", {
			message: {},
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 0,
				delta: "",
				partial: {
					content: [
						{
							type: "toolCall",
							id: "c1",
							name: "edit",
							arguments: { path: "/repo/parser.ts", oldText: "a", newText: "b\nc\nd" },
						},
					],
				},
			},
		});
		const preview2 = widgets.at(-1)!.join("\n");
		expect(preview2).toContain("~+3");
		expect(preview2).not.toContain("~+5");

		// After tool_end, canvas stays alive with continuation footer, then transitions to streaming reply.
		await fire("tool_execution_start", {
			toolCallId: "c1",
			toolName: "edit",
			args: { path: "/repo/parser.ts", oldText: "a", newText: "b\nc\nd" },
		});
		await fire("tool_execution_end", {
			toolCallId: "c1",
			toolName: "edit",
			isError: false,
			result: { details: { diff: "-1 a\n+1 b\n+2 c\n+3 d" } },
		});
		expect(widgets.at(-1)!.join("\n")).toContain("thinking next step…");

		clock += 350;
		await fire("message_update", {
			message: {},
			assistantMessageEvent: { type: "text_start", contentIndex: 1, partial: { content: [] } },
		});
		const replyCanvas = widgets.at(-1)!.join("\n");
		expect(replyCanvas).toContain("FLOW · REPLY");
		expect(replyCanvas).toContain("streaming reply…");

		// A second streamed edit that never executes rolls back cleanly on agent_end.
		clock += 350;
		await fire("message_update", {
			message: {},
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 2,
				partial: {
					content: [
						{},
						{},
						{ type: "toolCall", id: "c2", name: "write", arguments: { path: "/repo/ghost.ts", content: "x\ny" } },
					],
				},
			},
		});
		expect(widgets.at(-1)!.join("\n")).toContain("ghost.ts");
		await fire("agent_end", { messages: [] });
		const settled = widgets.at(-1)!.join("\n");
		expect(settled).toContain("parser.ts");
		expect(settled).not.toContain("ghost.ts");

		// A failed/aborted edit preview when no edit ever succeeded must NOT leave a fake ✓ EDIT stage.
		await fire("input", { text: "Try blocked edit", source: "interactive" });
		await fire("tool_execution_start", {
			toolCallId: "blocked-1",
			toolName: "edit",
			args: { path: "/repo/blocked.ts", oldText: "a", newText: "b" },
		});
		expect(widgets.at(-1)!.join("\n")).toContain("● EDIT");
		await fire("tool_execution_end", {
			toolCallId: "blocked-1",
			toolName: "edit",
			isError: true,
			result: { content: [{ type: "text", text: "blocked" }] },
		});
		await fire("agent_end", { messages: [] });
		const rolledBackStage = widgets.at(-1)!.join("\n");
		expect(rolledBackStage).toContain("○ EDIT");
		expect(rolledBackStage).not.toContain("✓ EDIT");
		expect(rolledBackStage).not.toContain("blocked.ts");

		// Multi-file apply_patch parses file targets during streaming preview and commits file branch cards.
		const patchInput = {
			patch: [
				"*** Begin Patch",
				"*** Update File: /repo/calc.mjs",
				"@@",
				"-  return n * 2;",
				"+  return n * 3;",
				"*** Add File: /repo/helper.mjs",
				"+export const ok = true;",
				"+export const two = 2;",
				"*** End Patch",
			].join("\n"),
		};
		await fire("input", { text: "Patch two files", source: "interactive" });
		await fire("tool_execution_start", { toolCallId: "ap-1", toolName: "apply_patch", args: patchInput });
		const pendingPatch = widgets.at(-1)!.join("\n");
		expect(pendingPatch).toContain("[◌ calc.mjs");
		expect(pendingPatch).toContain("[◌ helper.mjs");
		await fire("tool_execution_end", { toolCallId: "ap-1", toolName: "apply_patch", isError: false, result: {} });
		const committedPatch = widgets.at(-1)!.join("\n");
		expect(committedPatch).toContain("[◉ calc.mjs");
		expect(committedPatch).toContain("+1 -1");
		expect(committedPatch).toContain("[◉ helper.mjs");
		expect(committedPatch).toContain("+2 -0");
	});

	it("renders in a real TUI without overlapping Working, wrapping at narrow widths, or triggering scrollback full redraws", async () => {
		const term = new VirtualTerminal(100, 24);
		const tui = new TUI(term);
		tui.setLeftGutter(() => 28);
		let runLabel = "idle";
		let ctxPct = 10.0;
		const header = new OmkStatusHeaderComponent(
			() => ({
				version: "3.0.7",
				modelLabel: "gpt-6-luna",
				thinkingLevel: "medium",
				runState: runLabel === "running" ? "active" : "ok",
				runLabel,
				verifyState: "unknown",
				verifyLabel: "unverified",
				contextPercent: ctxPct,
				contextWindowTokens: 872_000,
				cwdLabel: "/repo",
				gitBranch: "main",
				planBadge: undefined,
				mcpReady: 1,
				mcpTotal: 1,
				herdrActive: false,
				filesSidebarMode: "open",
				todosVisible: true,
			}),
			() => tui.viewportTop === 0,
		);
		const headerContainer = new Container();
		headerContainer.addChild(header);
		const chat = new Container();
		for (let i = 0; i < 22; i++) chat.addChild(new Text(`Prior turn line ${i}`, 1, 0));
		const statusContainer = new Container();
		const widgetAbove = new Container();
		const widgetBelow = new Container();
		const extAbove = new Map<string, { render(w: number): string[]; invalidate(): void; dispose?(): void }>();
		const extBelow = new Map<string, { render(w: number): string[]; invalidate(): void; dispose?(): void }>();
		let workingVisible = true;
		let loader: ReturnType<typeof createInteractiveWorkingLoader> | undefined;
		let setWidgetCalls = 0;

		tui.addChild(headerContainer);
		tui.addChild(chat);
		tui.addChild(statusContainer);
		tui.addChild(widgetAbove);
		tui.addChild(new Text("│ PROMPT │", 1, 0));
		tui.addChild(widgetBelow);

		const syncWidgets = () =>
			renderWidgetPair({
				widgetContainerAbove: widgetAbove,
				widgetContainerBelow: widgetBelow,
				extensionWidgetsAbove: extAbove,
				extensionWidgetsBelow: extBelow,
				ui: tui,
				builtInHeader: header,
			});

		const ctx = {
			cwd: "/repo",
			hasUI: true,
			ui: {
				theme,
				notify: () => {},
				setWorkingMessage: () => {},
				setWorkingVisible: (visible: boolean) => {
					workingVisible = visible;
					if (!visible && loader) {
						loader.stop();
						statusContainer.removeChild(loader);
						loader = undefined;
						tui.requestRender();
					} else if (visible && !loader) {
						loader = createInteractiveWorkingLoader({
							ui: tui,
							theme,
							message: "Working...",
							startedAt: performance.now(),
							interruptKey: "esc",
							expandKey: "ctrl+o",
							pendingTools: () => 0,
							toolOutputExpanded: () => false,
						});
						statusContainer.addChild(loader);
						tui.requestRender();
					}
				},
				setWidget: (
					key: string,
					content:
						| string[]
						| ((
								t: TUI,
								thm: typeof theme,
						  ) => { render(w: number): string[]; invalidate(): void; dispose?(): void })
						| undefined,
				) => {
					setWidgetCalls += 1;
					extAbove.get(key)?.dispose?.();
					if (content === undefined) {
						extAbove.delete(key);
					} else if (typeof content === "function") {
						extAbove.set(key, content(tui, theme));
					} else {
						const c = new Container();
						for (const line of content) c.addChild(new Text(line, 1, 0));
						extAbove.set(key, c);
					}
					syncWidgets();
				},
			},
		};

		let clock = 10_000;
		const ext = await loadExtensionFromFactory(
			createProgressDiagramExtension({ env: { OMK_PROGRESS_DIAGRAM: "1" }, now: () => clock, tickMs: 0 }),
			"/repo",
			createEventBus(),
			createExtensionRuntime(),
			"<opt-in:progress-diagram>",
		);
		const fire = async (name: string, ev: unknown) => {
			for (const h of ext.handlers.get(name) ?? []) await h(ev as never, ctx as never);
		};

		const flushFrame = async () => {
			await new Promise((resolve) => setTimeout(resolve, 25));
			await term.waitForRender();
		};

		try {
			tui.start();
			await fire("session_start", { reason: "startup" });
			await flushFrame();

			runLabel = "running";
			await fire("input", { text: "Fix diagram overlap", source: "interactive" });
			if (workingVisible) {
				loader = createInteractiveWorkingLoader({
					ui: tui,
					theme,
					message: "Working...",
					startedAt: performance.now(),
					interruptKey: "esc",
					expandKey: "ctrl+o",
					pendingTools: () => 1,
					toolOutputExpanded: () => false,
				});
				statusContainer.addChild(loader);
			}
			await fire("agent_start", {});
			await fire("turn_start", {});
			await flushFrame();

			const redrawsBeforeTicks = tui.fullRedraws;
			const mountsAfterStart = setWidgetCalls;
			for (let i = 1; i <= 4; i++) {
				clock += 350;
				ctxPct += 0.5;
				await fire("tool_execution_start", {
					toolCallId: `t${i}`,
					toolName: "edit",
					args: { path: `/repo/src/very-long-module-name-${i}.ts`, oldText: "a", newText: "b\nc" },
				});
				header.invalidate();
				await flushFrame();
			}

			expect(workingVisible).toBe(false);
			expect(statusContainer.children).toHaveLength(0);
			// Persistent widget factory re-renders via tui.requestRender() without remounting or forcing full redraws.
			expect(setWidgetCalls).toBe(mountsAfterStart);
			expect(tui.fullRedraws).toBe(redrawsBeforeTicks);

			const viewportText = term.getViewport().join("\n");
			expect(viewportText).toContain("FLOW · EDIT");
			expect(viewportText).toContain("esc interrupt");
			expect(viewportText).not.toContain("Working...");

			// Narrow content width (44 cols) auto-switches to compact flow and never wraps box rows.
			const narrowLines = widgetAbove.render(44);
			for (const line of narrowLines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(44);
			}
			expect(narrowLines.join("\n")).not.toContain("╭──────╮");
			expect(narrowLines.join("\n")).toContain("EDIT");
		} finally {
			loader?.stop();
			tui.stop();
		}
	});

	it("preserves non-working status loaders when InteractiveMode.setWorkingVisible(false) hides Working", () => {
		const statusContainer = new Container();
		const working = { stop: vi.fn(), render: () => ["Working..."], invalidate() {} };
		const compaction = { stop: vi.fn(), render: () => ["Auto-compacting..."], invalidate() {} };
		statusContainer.addChild(compaction);
		statusContainer.addChild(working);

		const fakeMode = {
			workingVisible: true,
			loadingAnimation: working,
			autoCompactionLoader: compaction,
			retryLoader: undefined,
			statusContainer,
			session: { isStreaming: true },
			ui: { requestRender: vi.fn() },
			stopWorkingLoader: Reflect.get(InteractiveMode.prototype, "stopWorkingLoader"),
		};
		const setWorkingVisible = Reflect.get(InteractiveMode.prototype, "setWorkingVisible") as (
			this: typeof fakeMode,
			visible: boolean,
		) => void;

		setWorkingVisible.call(fakeMode, false);
		expect(working.stop).toHaveBeenCalledTimes(1);
		expect(fakeMode.loadingAnimation).toBeUndefined();
		expect(statusContainer.children).toEqual([compaction]);
	});
});
