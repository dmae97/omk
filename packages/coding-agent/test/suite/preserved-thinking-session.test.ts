import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import type { ExtensionFactory } from "../../src/core/sdk.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import {
	PrefixCheckingAnthropicServer,
	type PrefixCheckingServerOptions,
	thinkingIn,
} from "../helpers/prefix-checking-anthropic-server.ts";

// Claude 5.5 and later bind each thinking block to everything that came before it. OMK rewrites that
// on purpose (compaction, tool changes, extension prompts), and one stale block fails every later request.

describe("a session keeps working after the content before its thinking changed", () => {
	let tempDir: string;
	let agentDir: string;
	let server: PrefixCheckingAnthropicServer | undefined;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = join(tmpdir(), `omk-preserved-thinking-${process.pid}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(tempDir, "note.txt"), "the note\n");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		session?.dispose();
		session = undefined;
		await server?.close();
		server = undefined;
		rmSync(tempDir, { recursive: true, force: true });
	});

	async function open(
		options: PrefixCheckingServerOptions,
		extension: ExtensionFactory = () => {},
	): Promise<{ session: AgentSession; server: PrefixCheckingAnthropicServer }> {
		const started = await PrefixCheckingAnthropicServer.start(options);
		server = started;
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false, keepRecentTokens: 1 },
			retry: { enabled: false },
		});
		const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [(omk) => omk.registerProvider("anthropic", { baseUrl: started.baseUrl }), extension],
		});
		await resourceLoader.reload();
		const created = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-opus-5-6"),
			thinkingLevel: "high",
			settingsManager,
			sessionManager: SessionManager.inMemory(),
			authStorage,
			resourceLoader,
		});
		session = created.session;
		return { session: created.session, server: started };
	}

	function lastAssistant(current: AgentSession): { stopReason: string; errorMessage?: string } {
		const message = current.messages.filter((candidate) => candidate.role === "assistant").at(-1);
		if (message === undefined) throw new Error("no assistant message");
		return { stopReason: message.stopReason, errorMessage: message.errorMessage };
	}

	it("sends every thinking block back while nothing before them changes", async () => {
		const { session, server } = await open({
			replies: [
				{ thinking: "t1", toolUse: { name: "read", input: { path: "note.txt" } } },
				{ thinking: "t2", text: "read it" },
				{ thinking: "t3", text: "done" },
			],
		});

		await session.prompt("read the note");
		await session.prompt("again");

		expect(server.rejections).toEqual([]);
		expect(server.served.map(thinkingIn)).toEqual([[], ["t1"], ["t1", "t2"]]);
		expect(lastAssistant(session)).toEqual({ stopReason: "stop", errorMessage: undefined });
	});

	it("carries on when an extension changes the system prompt between turns", async () => {
		let turn = 0;
		const { session, server } = await open(
			{
				replies: [
					{ thinking: "t1", text: "one" },
					{ thinking: "t2", text: "two" },
					{ thinking: "t3", text: "three" },
				],
			},
			(omk) => {
				omk.on("before_agent_start", (event) => {
					turn += 1;
					return { systemPrompt: `${event.systemPrompt}\nturn ${Math.min(turn, 2)}` };
				});
			},
		);

		await session.prompt("one");
		await session.prompt("two");
		expect(lastAssistant(session)).toEqual({ stopReason: "stop", errorMessage: undefined });
		await session.prompt("three");

		// The prompt changed once: one rejection, and thinking produced after the change stays.
		expect(server.rejections).toEqual(["messages.1.content.0"]);
		expect(server.served.map(thinkingIn)).toEqual([[], [], ["t2"]]);
	});

	it("carries on after a compaction that keeps recent turns", async () => {
		const { session, server } = await open({
			replies: [
				{ thinking: "t1", text: "one" },
				{ thinking: "t2", text: "two" },
				{ thinking: "t3", text: "three" },
				{ thinking: "t4", text: "four" },
			],
		});

		await session.prompt("one");
		await session.prompt("two");
		const beforeCompaction = session.messages.length;
		await session.compact();
		expect(session.messages.length).toBeLessThan(beforeCompaction);
		expect(session.messages.some((message) => message.role === "assistant")).toBe(true);
		await session.prompt("three");
		expect(lastAssistant(session)).toEqual({ stopReason: "stop", errorMessage: undefined });
		await session.prompt("four");

		expect(lastAssistant(session)).toEqual({ stopReason: "stop", errorMessage: undefined });
		expect(server.rejections).toHaveLength(1);
		expect(thinkingIn(server.served.at(-1)!)).toEqual(["t3"]);
	});

	it("carries on when the tool list changes in the middle of the conversation", async () => {
		const { session, server } = await open({
			replies: [
				{ thinking: "t1", text: "one" },
				{ thinking: "t2", text: "two" },
			],
		});

		await session.prompt("one");
		session.setActiveToolsByName(["read"]);
		await session.prompt("two");

		expect(lastAssistant(session)).toEqual({ stopReason: "stop", errorMessage: undefined });
		expect(server.rejections).toEqual(["messages.1.content.0"]);
	});

	it("keeps all thinking of a running tool loop with OMK_TIERED_COMPACTION on", async () => {
		vi.stubEnv("OMK_TIERED_COMPACTION", "1");
		writeFileSync(join(tempDir, "note.txt"), "a long note\n".repeat(400));
		const calls = 14;
		const { session, server } = await open({
			replies: [
				...Array.from({ length: calls }, (_, index) => ({
					thinking: `t${index}`,
					toolUse: { name: "read", input: { path: "note.txt" } },
				})),
				{ thinking: "last", text: "done" },
			],
		});

		await session.prompt("read the note again and again");

		expect(lastAssistant(session)).toEqual({ stopReason: "stop", errorMessage: undefined });
		expect(server.rejections).toEqual([]);
		expect(thinkingIn(server.served.at(-1)!)).toHaveLength(calls);
	});
});
