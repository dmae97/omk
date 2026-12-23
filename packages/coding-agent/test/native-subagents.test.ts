import type { Api, Model } from "omk-ai";
import { describe, expect, it, vi } from "vitest";
import {
	createNativeSubagentsExtension,
	isNativeSubagentsEnabled,
} from "../src/core/extensions/builtin/native-subagents.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import {
	BUILTIN_SUBAGENT_PRESETS,
	cleanupSubagentWorkspace,
	prepareSubagentWorkspace,
	READ_ONLY_SUBAGENT_TOOLS,
	resolveSubagentModelTier,
	resolveSubagentToolNames,
	SubagentManager,
	type SubagentNotification,
	type SubagentRunner,
	type SubagentTurnRequest,
	WRITE_SUBAGENT_TOOLS,
} from "../src/core/subagents/index.ts";

function fakeModel(provider: string, id: string, reasoning = false): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid",
		reasoning,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

describe("AGY-benchmarked native subagents", () => {
	it("stays off by default (G0 flag-off parity) and registers 4 tools when OMK_NATIVE_SUBAGENTS=1", () => {
		expect(isNativeSubagentsEnabled({})).toBe(false);
		expect(isNativeSubagentsEnabled({ OMK_NATIVE_SUBAGENTS: "0" })).toBe(false);
		expect(isNativeSubagentsEnabled({ OMK_NATIVE_SUBAGENTS: "1" })).toBe(true);

		const toolsOff: ToolDefinition[] = [];
		const apiOff = {
			on: vi.fn(),
			registerTool: (tool: ToolDefinition) => toolsOff.push(tool),
			sendMessage: vi.fn(),
		} as unknown as ExtensionAPI;
		createNativeSubagentsExtension({ env: {} })(apiOff);
		expect(toolsOff).toHaveLength(0);

		const toolsOn: ToolDefinition[] = [];
		const apiOn = {
			on: vi.fn(),
			registerTool: (tool: ToolDefinition) => toolsOn.push(tool),
			sendMessage: vi.fn(),
		} as unknown as ExtensionAPI;
		createNativeSubagentsExtension({ env: { OMK_NATIVE_SUBAGENTS: "1" } })(apiOn);
		expect(toolsOn.map((t) => t.name)).toEqual([
			"define_subagent",
			"invoke_subagent",
			"send_message",
			"manage_subagents",
		]);
	});

	it("scopes built-in preset tools cleanly (read-only vs write) and resolves model tiers", () => {
		const research = BUILTIN_SUBAGENT_PRESETS.find((p) => p.name === "research")!;
		const self = BUILTIN_SUBAGENT_PRESETS.find((p) => p.name === "self")!;
		expect(resolveSubagentToolNames(research)).toEqual([...READ_ONLY_SUBAGENT_TOOLS]);
		expect(resolveSubagentToolNames(research)).not.toContain("edit");
		expect(resolveSubagentToolNames(research)).not.toContain("bash");
		expect(resolveSubagentToolNames(self)).toEqual([...WRITE_SUBAGENT_TOOLS]);

		const parent = fakeModel("google", "gemini-2.5-pro", true);
		const models = [
			parent,
			fakeModel("google", "gemini-2.5-flash-lite", false),
			fakeModel("google", "gemini-2.5-flash", false),
			fakeModel("anthropic", "claude-opus-4-6", true),
		];
		expect(resolveSubagentModelTier("inherit", parent, models)?.id).toBe("gemini-2.5-pro");
		expect(resolveSubagentModelTier("flash_lite", parent, models)?.id).toBe("gemini-2.5-flash-lite");
		expect(resolveSubagentModelTier("flash", parent, models)?.id).toBe("gemini-2.5-flash");
		expect(resolveSubagentModelTier("pro", parent, models)?.id).toBe("gemini-2.5-pro");
		expect(resolveSubagentModelTier("anthropic/claude-opus-4-6", parent, models)?.id).toBe("claude-opus-4-6");
	});

	it("supports define, background invoke, reactive notification, persistent sendMessage, and recursive kill", async () => {
		const seen: SubagentTurnRequest[] = [];
		const disposed: string[] = [];
		const notes: SubagentNotification[] = [];

		const runner: SubagentRunner = {
			async runTurn(req) {
				seen.push(req);
				return {
					text: `reply:${req.role}:turn=${req.isFollowUp ? "followup" : "initial"}:${req.prompt}`,
					resolvedModel: "google/gemini-2.5-flash",
				};
			},
			disposeInstance(id) {
				disposed.push(id);
			},
		};

		const mgr = new SubagentManager({
			cwd: "/repo",
			runner,
			maxDepth: 2,
			onNotification: (n) => notes.push(n),
		});

		expect(() => mgr.define({ name: "research", description: "override", systemPrompt: "no" })).toThrow(
			/Cannot overwrite built-in/,
		);

		const custom = mgr.define({
			name: "sql-auditor",
			description: "Audits SQL migrations",
			systemPrompt: "Inspect migration files only.",
			enableWriteTools: false,
		});
		expect(custom.enableWriteTools).toBe(false);

		const parentSnap = await mgr.invoke({
			typeName: "sql-auditor",
			role: "Migration Auditor",
			prompt: "Check 001.sql",
			model: "flash",
		});
		await mgr.waitForIdle(parentSnap.id);

		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatchObject({
			subagentId: parentSnap.id,
			role: "Migration Auditor",
			state: "idle",
			turns: 1,
		});

		// Follow-up message continues the SAME worker instead of spawning a new one
		mgr.sendMessage(parentSnap.id, "Check 002.sql too");
		const afterFollowUp = await mgr.waitForIdle(parentSnap.id);
		expect(afterFollowUp.turns).toBe(2);
		expect(seen[1].isFollowUp).toBe(true);
		expect(notes).toHaveLength(2);

		// Spawn a child worker under parentSnap, then kill parentSnap -> recursive kill
		const childSnap = await mgr.invoke({
			typeName: "research",
			role: "Helper Reader",
			prompt: "Read schema",
			parentId: parentSnap.id,
		});
		await mgr.waitForIdle(childSnap.id);

		const killed = await mgr.kill([parentSnap.id]);
		expect(killed).toContain(parentSnap.id);
		expect(killed).toContain(childSnap.id);
		expect(disposed).toEqual(expect.arrayContaining([parentSnap.id, childSnap.id]));
		expect(() => mgr.sendMessage(parentSnap.id, "after kill")).toThrow(/killed/);
	});

	it("provisions and cleans up share/branch git worktrees and fails closed outside git repos", async () => {
		const gitCalls: string[][] = [];
		const git = async (args: readonly string[]) => {
			gitCalls.push([...args]);
			return { stdout: args[0] === "rev-parse" ? "/repo\n" : "", stderr: "" };
		};

		const inherited = await prepareSubagentWorkspace("inherit", "/repo", "s-1", git, "/tmp/ws");
		expect(inherited).toEqual({ mode: "inherit", cwd: "/repo", ephemeral: false, parentCwd: "/repo" });
		expect(gitCalls).toHaveLength(0);

		const shared = await prepareSubagentWorkspace("share", "/repo", "s-2", git, "/tmp/ws");
		expect(shared.ephemeral).toBe(true);
		expect(gitCalls.at(-1)).toEqual(["worktree", "add", "--detach", "/tmp/ws/omk-subagent-ws-s-2", "HEAD"]);
		await cleanupSubagentWorkspace(shared, git);
		expect(gitCalls.at(-1)).toEqual(["worktree", "remove", "/tmp/ws/omk-subagent-ws-s-2"]);

		const branched = await prepareSubagentWorkspace("branch", "/repo", "s-3", git, "/tmp/ws");
		expect(branched.branchName).toBe("omk-subagent/s-3");
		await cleanupSubagentWorkspace(branched, git);
		expect(gitCalls.at(-1)).toEqual(["branch", "-D", "omk-subagent/s-3"]);

		const failingGit = async () => {
			throw new Error("not a git repo");
		};
		await expect(prepareSubagentWorkspace("share", "/not-git", "s-4", failingGit)).rejects.toThrow(
			/requires a git repository/,
		);
	});

	it("wires extension tools end-to-end with reactive omk.sendMessage delivery and shutdown cleanup", async () => {
		const tools = new Map<string, ToolDefinition>();
		const handlers = new Map<string, Array<() => Promise<void> | void>>();
		const delivered: unknown[] = [];
		const recorded: unknown[] = [];

		const api = {
			on(event: string, fn: () => Promise<void> | void) {
				handlers.set(event, [...(handlers.get(event) ?? []), fn]);
			},
			registerTool(tool: ToolDefinition) {
				tools.set(tool.name, tool);
			},
			sendMessage(msg: unknown) {
				delivered.push(msg);
			},
			appendEntry(customType: string, data: unknown) {
				recorded.push({ customType, data });
			},
		} as unknown as ExtensionAPI;

		const ctx = { cwd: "/repo", hasUI: false } as unknown as ExtensionContext;
		createNativeSubagentsExtension({
			env: { OMK_NATIVE_SUBAGENTS: "1" },
			runnerFactory: () => ({
				async runTurn(req) {
					return { text: `done:${req.prompt}` };
				},
			}),
		})(api);

		const invokeRes = await tools
			.get("invoke_subagent")!
			.execute(
				"tc-1",
				{ typeName: "research", role: "API Tracer", prompt: "Trace auth" },
				undefined,
				undefined,
				ctx,
			);
		const id = (invokeRes.details as { id: string }).id;
		await new Promise((r) => setTimeout(r, 20));

		expect(delivered).toHaveLength(1);
		expect((delivered[0] as { customType: string; content: string }).customType).toBe("subagent_message");
		expect((delivered[0] as { content: string }).content).toContain("done:Trace auth");
		// This runner reports no cost, so the turn is recorded as unknown, never as free.
		expect(recorded).toEqual([
			{ customType: "subagent_turn_cost", data: expect.objectContaining({ subagentId: id, costUsd: null }) },
		]);

		const listRes = await tools
			.get("manage_subagents")!
			.execute("tc-2", { action: "list" }, undefined, undefined, ctx);
		expect((listRes.content[0] as { text: string }).text).toContain(id);

		for (const fn of handlers.get("session_shutdown") ?? []) await fn();
	});
});
