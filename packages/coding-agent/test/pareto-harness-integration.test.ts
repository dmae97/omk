import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "omk-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDurableGoal } from "../src/core/durable-goal.ts";
import { DurableGoalStore } from "../src/core/durable-goal-store.ts";
import {
	parseVerifyCommandText,
	resolveVerifyCommand,
} from "../src/core/extensions/builtin/goal-controller-verify-args.ts";
import { GoalAcceptance } from "../src/core/goal-acceptance.ts";
import { runGoalTwoStageCheck } from "../src/core/goal-verify/two-stage-runner.ts";
import { collectHarnessDoctorReport } from "../src/core/harness-doctor.ts";
import { collectOptInHarnessExtensions } from "../src/core/opt-in-harness-extensions.ts";
import { applyParetoModelSwitch, morphAndFilterToolsForTurn } from "../src/core/pareto-session-bridge.ts";
import { assembleSessionSystemPrompt } from "../src/core/session-system-prompt.ts";
import { estimateTextTokens } from "../src/core/tool-morphing/index.ts";
import { mountFilesSidebarOnMode } from "../src/modes/interactive/files-sidebar-setup.ts";

describe("Pareto harness end-to-end runtime integration", () => {
	const dirs: string[] = [];
	const makeDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "omk-pareto-int-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		delete process.env.OMK_GOAL_AST_AUDIT;
		delete process.env.OMK_GOAL_VERIFY_TWO_STAGE;
		delete process.env.OMK_PARETO_HARNESS;
		delete process.env.OMK_TUI_IDE_PLUGIN;
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("preserves G0 byte parity when off and activates Core-4 + Tool Morphing under OMK_PARETO_HARNESS=1", () => {
		const base = {
			cwd: "/workspace/demo",
			toolNames: ["read", "bash", "edit", "write", "diagnostics"],
			hasTool: () => true,
			toolPromptSnippets: new Map([
				["read", "Read files"],
				["bash", "Run bash"],
				["edit", "Edit files"],
				["write", "Write files"],
				["diagnostics", "Diagnostics"],
			]),
			toolPromptGuidelines: new Map<string, readonly string[]>(),
			skills: [],
			contextFiles: [],
			model: { provider: "openai-codex", id: "gpt-5.3-codex" },
		};

		const offPrompt = assembleSessionSystemPrompt({ ...base, env: {} });
		const paretoPrompt = assembleSessionSystemPrompt({ ...base, env: { OMK_PARETO_HARNESS: "1" } });

		expect(offPrompt.prompt).not.toContain("<tool_morph");
		expect(paretoPrompt.prompt).toContain('<tool_morph family="codex">');
		expect(paretoPrompt.prompt).toContain("apply_patch");
		expect(estimateTextTokens(paretoPrompt.prompt.slice(0, paretoPrompt.cacheBoundary))).toBeLessThanOrEqual(1_200);
	});

	it("wires /goal verify --auto inference and AST Anti-Reward-Hacking rejection inside GoalAcceptance", async () => {
		const repo = makeDir();
		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
		mkdirSync(join(repo, "src"), { recursive: true });
		writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "vitest --run" } }));
		writeFileSync(join(repo, "src/auth.ts"), "export function ok() { return true; }\n");
		execFileSync("git", ["add", "."], { cwd: repo });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

		const parsed = parseVerifyCommandText("verify --auto --lock-tests");
		expect(parsed.auto).toBe(true);
		expect(parsed.lockTests).toBe(true);
		expect(resolveVerifyCommand(parsed, repo)).toBe("npm test");

		// Inject reward-hacking empty catch block in production code while test command exits 0.
		writeFileSync(join(repo, "src/auth.ts"), "export function ok() { try { return true; } catch (e) {} }\n");
		const store = new DurableGoalStore(join(repo, ".omk/goals/goal.jsonl"));
		const created = await store.create(
			createDurableGoal({
				id: "g1",
				objective: "fix auth",
				maxRounds: 3,
				now: "2026-12-14T00:00:00.000Z",
			}),
		);

		process.env.OMK_GOAL_AST_AUDIT = "1";
		const acceptance = new GoalAcceptance(
			() =>
				({
					run: async () => ({
						receiptId: "r-1",
						digest: "a".repeat(64),
						capturedAt: "2026-12-14T00:00:01.000Z",
						status: "passed",
						exitCode: 0,
						passed: true,
						gateReason: "ok",
						workspace: { sha256: "b".repeat(64), completeness: "complete" },
						outputTail: "ok",
					}),
					receiptMatches: () => true,
				}) as never,
		);
		acceptance.approve(created, "npm test");
		const outcome = await acceptance.check(store, created, repo);
		expect(outcome.result.passed).toBe(false);
		expect(outcome.result.lockViolation).toContain("Anti-Reward-Hacking gate rejected completion");
		expect(outcome.result.lockViolation).toContain("src/auth.ts:1");
	});

	it("disables progress-diagram extension when OMK_TUI_IDE_PLUGIN=0, expands OMK_PARETO_HARNESS in doctor, and preserves /todos in lean CLI", () => {
		expect(collectOptInHarnessExtensions({ OMK_PROGRESS_DIAGRAM: "1", OMK_TUI_IDE_PLUGIN: "0" })).toHaveLength(0);
		expect(collectOptInHarnessExtensions({ OMK_PROGRESS_DIAGRAM: "1" })).toHaveLength(1);
		expect(collectOptInHarnessExtensions({ OMK_PARETO_HARNESS: "1" })).toHaveLength(1);

		const doctor = collectHarnessDoctorReport({ env: { OMK_PARETO_HARNESS: "1" } });
		const byVar = new Map(doctor.optIns.map((x) => [x.envVar, x]));
		expect(byVar.get("OMK_PARETO_HARNESS")?.enabled).toBe(true);
		expect(byVar.get("OMK_TOOL_MORPHING")?.enabled).toBe(true);
		expect(byVar.get("OMK_AUTO_ESCALATION")?.enabled).toBe(true);
		expect(byVar.get("OMK_WORKTREE_RACE")?.enabled).toBe(true);
		expect(doctor.summary.optInActive).toBe(10);

		// OMK_TUI_IDE_PLUGIN=0 mounts zero overlays while keeping /todos and Alt+T functional.
		process.env.OMK_TUI_IDE_PLUGIN = "0";
		const showOverlay = vi.fn();
		const requestRender = vi.fn();
		let showTodos = true;
		const actions = new Map<string, () => void>();
		const ctrl = mountFilesSidebarOnMode(
			{ showOverlay, requestRender } as never,
			{
				getShowTodos: () => showTodos,
				setShowTodos: (v: boolean) => {
					showTodos = v;
				},
			} as never,
			() => "/tmp",
			() => ({ getText: () => "", setText: () => {} }) as never,
			{ onAction: (action, fn) => actions.set(action, fn) },
			() => {},
		);
		expect(showOverlay).not.toHaveBeenCalled();
		expect(ctrl?.getDisplayState()).toBe("hidden");
		expect(ctrl?.isTodosVisible()).toBe(true);
		expect(ctrl?.handleTodosCommand("hide")).toContain("TODOS hidden");
		expect(ctrl?.isTodosVisible()).toBe(false);
		actions.get("app.todos.toggle")?.();
		expect(ctrl?.isTodosVisible()).toBe(true);
		expect(ctrl?.handleCommand("open")).toContain("omk-tui-ide plugin off");
	});

	it("wires turn-level tool morphing + Core-4 filtering, cross-provider handoff on switch, and 2-stage verify fail-fast", async () => {
		const dummyTools = ["read", "bash", "edit", "write", "mcp_a", "mcp_b"].map(
			(name) =>
				({
					name,
					label: name,
					description: name,
					parameters: {},
					execute: async () => ({ content: [], details: {} }),
				}) as unknown as AgentTool,
		);
		const morphed = morphAndFilterToolsForTurn({
			tools: dummyTools,
			cwd: "/workspace/demo",
			model: { provider: "openai-codex", id: "gpt-5.3-codex" },
			env: { OMK_PARETO_HARNESS: "1" },
		});
		expect(morphed.map((t) => t.name).sort()).toEqual(["apply_patch", "bash", "read", "write"]);

		const longText = "context detail ".repeat(1_200);
		const agent = {
			state: {
				messages: [
					{ role: "user", content: [{ type: "text", text: "/goal fix api --lock-tests" }], timestamp: 1 },
					{ role: "user", content: [{ type: "text", text: longText }], timestamp: 2 },
				] as AgentMessage[],
			},
		};
		const pkt = applyParetoModelSwitch(
			agent,
			{ provider: "zai", id: "glm-5.3-flash" },
			{ provider: "openai-codex", id: "gpt-5.3-codex" },
			"/tmp",
			{ OMK_PARETO_HARNESS: "1" },
		);
		expect(pkt).toBeDefined();
		expect(pkt!.estimatedTokens).toBeLessThanOrEqual(1_800);
		expect(agent.state.messages).toHaveLength(1);

		// 2-stage verify runs Stage-1 subset first and fails fast without running Stage-2.
		const repo = makeDir();
		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
		mkdirSync(join(repo, "src"), { recursive: true });
		mkdirSync(join(repo, "test"), { recursive: true });
		writeFileSync(
			join(repo, "package.json"),
			JSON.stringify({ scripts: { test: "vitest --run" }, devDependencies: { vitest: "4.1.11" } }),
		);
		writeFileSync(join(repo, "src/x.ts"), "export const x = 1;\n");
		writeFileSync(join(repo, "test/x.test.ts"), 'import { x } from "../src/x.ts";\nexpect(x).toBe(1);\n');
		execFileSync("git", ["add", "."], { cwd: repo });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
		writeFileSync(join(repo, "src/x.ts"), "export const x = 2;\n");

		const commandsRun: string[] = [];
		const store = new DurableGoalStore(join(repo, ".omk/goals/g2.jsonl"));
		const created = await store.create(
			createDurableGoal({ id: "g2", objective: "check two-stage", maxRounds: 2, now: "2026-12-14T00:00:00.000Z" }),
		);
		process.env.OMK_GOAL_VERIFY_TWO_STAGE = "1";
		const acceptance = new GoalAcceptance(
			() =>
				({
					run: async (cmd: string) => {
						commandsRun.push(cmd);
						return {
							receiptId: "r-s1",
							digest: "c".repeat(64),
							capturedAt: "2026-12-14T00:00:01.000Z",
							status: "failed",
							exitCode: 1,
							passed: false,
							gateReason: "stage1 failed",
							workspace: { sha256: "d".repeat(64), completeness: "complete" },
							outputTail: "FAIL test/x.test.ts",
						};
					},
					receiptMatches: () => true,
				}) as never,
		);
		acceptance.approve(created, "npm test");
		const res = await acceptance.check(store, created, repo);
		expect(res.result.passed).toBe(false);
		expect(commandsRun).toEqual(["npx vitest run test/x.test.ts"]);

		// Stage-1 timeout must report status="timeout" (not "aborted") so /goal settlement continues repair.
		const parentStop = new AbortController();
		const timedOutRes = await runGoalTwoStageCheck({
			cwd: repo,
			command: "npm test",
			stop: parentStop.signal,
			stage1TimeoutMs: 25,
			env: { OMK_GOAL_VERIFY_TWO_STAGE: "1" },
			runCommand: async (_cmd, sig) =>
				await new Promise((resolve) => {
					sig.addEventListener(
						"abort",
						() =>
							resolve({
								receiptId: "r-timeout",
								digest: "e".repeat(64),
								capturedAt: "2026-12-14T00:00:02.000Z",
								status: "aborted",
								exitCode: null,
								passed: false,
								gateReason: "aborted",
								workspace: { sha256: "f".repeat(64), completeness: "complete" },
								outputTail: "",
							}),
						{ once: true },
					);
				}),
		});
		expect(timedOutRes.passed).toBe(false);
		expect(timedOutRes.status).toBe("timeout");
		expect(timedOutRes.gateReason).toContain("stage-1 verification timed out");
	});
});
