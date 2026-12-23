import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import { getModel, type ToolResultMessage } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { OVERFLOW_EMERGENCY_SHED_ENV } from "../src/core/compaction/emergency-shed.ts";
import { COMPACT_MASK_STALE_ENV } from "../src/core/compaction/observation-masking.ts";
import { EDIT_OSCILLATION_GUARD_ENV } from "../src/core/edit-oscillation-guard.ts";
import { FILE_CHECKPOINTS_ENV } from "../src/core/file-checkpoint-types.ts";
import { FRONTIER_HARNESS_ENV } from "../src/core/frontier-harness/index.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { TOOL_CIRCUIT_BREAKER_ENV } from "../src/core/tool-circuit-breaker.ts";
import { TOOL_RESULT_BUDGET_ENV } from "../src/core/tool-result-budget.ts";
import { EDIT_FUZZY_MATCH_ENV } from "../src/core/tools/edit-stage-match.ts";
import { WRITE_STALE_GUARD_ENV } from "../src/core/tools/file-read-ledger.ts";
import { READ_DEDUP_ENV } from "../src/core/tools/read-dedup.ts";

let dir: string;
let agentDir: string;
const FLAG_KEYS = [
	EDIT_FUZZY_MATCH_ENV,
	WRITE_STALE_GUARD_ENV,
	COMPACT_MASK_STALE_ENV,
	OVERFLOW_EMERGENCY_SHED_ENV,
	FILE_CHECKPOINTS_ENV,
	READ_DEDUP_ENV,
	TOOL_CIRCUIT_BREAKER_ENV,
	EDIT_OSCILLATION_GUARD_ENV,
	TOOL_RESULT_BUDGET_ENV,
	FRONTIER_HARNESS_ENV,
] as const;
const savedFlags = new Map<string, string | undefined>();

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "omk-e2e-harness-"));
	agentDir = mkdtempSync(join(tmpdir(), "omk-e2e-agent-"));
	for (const key of FLAG_KEYS) {
		savedFlags.set(key, process.env[key]);
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of FLAG_KEYS) {
		const prev = savedFlags.get(key);
		if (prev === undefined) delete process.env[key];
		else process.env[key] = prev;
	}
	rmSync(dir, { recursive: true, force: true });
	rmSync(agentDir, { recursive: true, force: true });
});

async function bootSession() {
	const authStorage = AuthStorage.inMemory();
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	return createAgentSession({
		cwd: dir,
		agentDir,
		authStorage,
		modelRegistry,
		settingsManager: SettingsManager.inMemory(),
		sessionManager: SessionManager.inMemory(dir),
	});
}

function makePairedToolMessages(count: number, body: string): AgentMessage[] {
	const out: AgentMessage[] = [];
	for (let i = 0; i < count; i++) {
		const id = `c-${i}`;
		out.push(
			{
				role: "assistant",
				content: [{ type: "toolCall", id, name: "bash", arguments: { command: `echo ${i}` } }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "m",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 1000 + i,
			},
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "bash",
				content: [{ type: "text", text: body }],
				isError: false,
				timestamp: 1000 + i,
			},
		);
	}
	return out;
}

describe("Real createAgentSession harness upgrades E2E", () => {
	it("G0 flag-off session leaves /rewind unregistered and preserves baseline edit/write/context behavior", async () => {
		const target = join(dir, "app.ts");
		writeFileSync(target, "function f() {\n    const x = 1;\n    return x;\n}\n");

		const { session } = await bootSession();
		try {
			expect(session.extensionRunner.getCommand("rewind")).toBeUndefined();
			const tools = new Map(session.agent.state.tools.map((t) => [t.name, t]));
			// Unread write is allowed when OMK_WRITE_STALE_GUARD is off.
			await tools
				.get("write")!
				.execute("w1", { path: "app.ts", content: "function f() {\n    const x = 1;\n    return x;\n}\n" });
			// Indent-drift edit fails when OMK_EDIT_FUZZY_MATCH is off.
			await expect(
				tools.get("edit")!.execute("e1", {
					path: "app.ts",
					edits: [{ oldText: "  const x = 1;\n  return x;", newText: "  const x = 2;\n  return x;" }],
				}),
			).rejects.toThrow();

			const body = "trace line\n".repeat(40);
			const msgs = makePairedToolMessages(12, body);
			const transformed = await session.agent.transformContext!(msgs);
			expect(transformed).toEqual(msgs);
		} finally {
			session.dispose();
		}
	});

	it("flag-on session wires stale-write guard, stage-3 fuzzy edit, cache-stable observation masking, and /rewind", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[WRITE_STALE_GUARD_ENV] = "1";
		process.env[COMPACT_MASK_STALE_ENV] = "1";
		process.env[FILE_CHECKPOINTS_ENV] = "1";

		const target = join(dir, "app.ts");
		writeFileSync(target, "function f() {\n    const x = 1;\n    return x;\n}\n");

		const { session } = await bootSession();
		try {
			expect(session.extensionRunner.getCommand("rewind")).toBeDefined();
			const tools = new Map(session.agent.state.tools.map((t) => [t.name, t]));

			// 1. Write over unread existing file is refused by session FileReadLedger.
			await expect(tools.get("write")!.execute("w0", { path: "app.ts", content: "clobbered" })).rejects.toThrow(
				/Refusing to overwrite app\.ts.*not read/,
			);

			// 2. Read registers digest -> stage-3 indent-drift edit succeeds & refreshes digest -> write succeeds.
			await tools.get("read")!.execute("r1", { path: "app.ts" });
			await tools.get("edit")!.execute("e1", {
				path: "app.ts",
				edits: [{ oldText: "  const x = 1;\n  return x;", newText: "  const x = 42;\n  return x;" }],
			});
			expect(readFileSync(target, "utf-8")).toBe("function f() {\n    const x = 42;\n    return x;\n}\n");

			await tools.get("write")!.execute("w1", {
				path: "app.ts",
				content: "function f() {\n    const x = 99;\n    return x;\n}\n",
			});
			expect(readFileSync(target, "utf-8")).toBe("function f() {\n    const x = 99;\n    return x;\n}\n");

			// 3. Outbound transformContext masks oldest 5 tool results out of 12 (polling step 5, keepRecent 5).
			const body = "trace line\n".repeat(40);
			const msgs = makePairedToolMessages(12, body);
			const projected = await session.agent.transformContext!(msgs);
			expect(projected).not.toBe(msgs);
			const toolResults = projected.filter((m): m is ToolResultMessage => m.role === "toolResult");
			expect(toolResults).toHaveLength(12);
			expect((toolResults[0].content[0] as { text: string }).text).toMatch(/^\[old tool output:/);
			expect((toolResults[4].content[0] as { text: string }).text).toMatch(/^\[old tool output:/);
			expect((toolResults[5].content[0] as { text: string }).text).toBe(body);
			expect((toolResults[11].content[0] as { text: string }).text).toBe(body);
		} finally {
			session.dispose();
		}
	});

	it("composes Round 1-3 harnesses end-to-end (read-dedup + masking sync, enforce guard, frontier prompt, breaker, oscillation, budget)", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[WRITE_STALE_GUARD_ENV] = "enforce";
		process.env[COMPACT_MASK_STALE_ENV] = "1";
		process.env[OVERFLOW_EMERGENCY_SHED_ENV] = "1";
		process.env[FILE_CHECKPOINTS_ENV] = "1";
		process.env[READ_DEDUP_ENV] = "1";
		process.env[TOOL_CIRCUIT_BREAKER_ENV] = "1";
		process.env[EDIT_OSCILLATION_GUARD_ENV] = "1";
		process.env[TOOL_RESULT_BUDGET_ENV] = "1";
		process.env[FRONTIER_HARNESS_ENV] = "1";

		const target = join(dir, "large.ts");
		const largeBody = Array.from({ length: 45 }, (_, i) => `export const line_${i} = "${"v".repeat(32)}";`).join(
			"\n",
		);
		writeFileSync(target, largeBody);

		const authStorage = AuthStorage.inMemory();
		const modelRegistry = ModelRegistry.inMemory(authStorage);
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5"),
			authStorage,
			modelRegistry,
			settingsManager: SettingsManager.inMemory(),
			sessionManager: SessionManager.inMemory(dir),
		});
		try {
			await session.bindExtensions({});
			const tools = new Map(session.agent.state.tools.map((t) => [t.name, t]));
			const readTool = tools.get("read")!;

			// 1. First read returns full body; immediate repeat returns compact dedup stub.
			const r1 = await readTool.execute("read-1", { path: "large.ts" });
			expect((r1.content[0] as { text: string }).text).toBe(largeBody);
			const r2 = await readTool.execute("read-2", { path: "large.ts" });
			expect((r2.content[0] as { text: string }).text).toContain("[Unchanged since prior read in this session:");

			// 2. When outbound transformContext masks `read-1`, read-dedup auto-invalidates so the next read reprints immediately.
			const msgs: AgentMessage[] = [
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "large.ts" } }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 10,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 20,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 99,
				},
				{
					role: "toolResult",
					toolCallId: "read-1",
					toolName: "read",
					content: [{ type: "text", text: largeBody }],
					isError: false,
					timestamp: 100,
				},
				...makePairedToolMessages(10, "trace line\n".repeat(40)),
			];
			const projected = await session.agent.transformContext!(msgs);
			expect(((projected[1] as ToolResultMessage).content[0] as { text: string }).text).toMatch(
				/^\[old tool output:/,
			);

			const r3 = await readTool.execute("read-3", { path: "large.ts" });
			expect((r3.content[0] as { text: string }).text).toBe(largeBody);

			// 3. Frontier harness prompt extension injects <frontier_harness family="claude"> alongside <model_preset>.
			const startRes = await session.extensionRunner.emitBeforeAgentStart("test", undefined, "BASE", { cwd: dir });
			expect(startRes?.systemPrompt).toContain('<frontier_harness family="claude">');

			// 4. Circuit breaker opens after 4 failing calls to a non-core tool.
			for (let i = 0; i < 4; i++) {
				const decision = await session.extensionRunner.emitToolCall({
					type: "tool_call",
					toolCallId: `mcp-${i}`,
					toolName: "mcp_flaky_fetch",
					input: { n: i },
				});
				expect(decision?.block).not.toBe(true);
				await session.extensionRunner.emitToolResult({
					type: "tool_result",
					toolCallId: `mcp-${i}`,
					toolName: "mcp_flaky_fetch",
					input: { n: i },
					content: [{ type: "text", text: "502 upstream timeout" }],
					isError: true,
					details: undefined,
				});
				await session.extensionRunner.emit({
					type: "tool_execution_end",
					toolCallId: `mcp-${i}`,
					toolName: "mcp_flaky_fetch",
					result: { content: [{ type: "text", text: "502 upstream timeout" }], details: {} },
					isError: true,
				});
			}
			const blocked = await session.extensionRunner.emitToolCall({
				type: "tool_call",
				toolCallId: "mcp-4",
				toolName: "mcp_flaky_fetch",
				input: { n: 4 },
			});
			expect(blocked).toMatchObject({ block: true, reason: expect.stringContaining("circuit breaker open") });
		} finally {
			session.dispose();
		}
	});
});
