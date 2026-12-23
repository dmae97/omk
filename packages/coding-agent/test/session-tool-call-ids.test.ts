import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentMessage, inspectTranscriptIntegrity } from "omk-agent-core";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider, type ToolResultMessage } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: Date.now() });

const calls = (...ids: string[]) =>
	fauxAssistantMessage(
		ids.map((id) => ({ ...fauxToolCall("read", { path: "a.ts" }), id })),
		{ stopReason: "toolUse" },
	);

const result = (toolCallId: string): AgentMessage => ({
	role: "toolResult",
	toolCallId,
	toolName: "read",
	content: [{ type: "text", text: "contents" }],
	isError: false,
	timestamp: Date.now(),
});

function callIds(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap((message) =>
		message.role === "assistant"
			? message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []))
			: [],
	);
}

describe("sessions saved with reused or missing tool call ids", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `omk-call-ids-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(join(tempDir, "project"), { recursive: true });
		mkdirSync(join(tempDir, "agent"), { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	function author(messages: AgentMessage[]): string {
		const manager = SessionManager.create(join(tempDir, "project"), join(tempDir, "sessions"));
		for (const message of messages) manager.appendMessage(message as Parameters<typeof manager.appendMessage>[0]);
		const file = manager.getSessionFile();
		if (!file) throw new Error("expected a persisted session file");
		return file;
	}

	async function open(sessionFile: string) {
		const faux = registerFauxProvider();
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey(faux.getModel().provider, "faux-key");
		const { session } = await createAgentSession({
			cwd: join(tempDir, "project"),
			agentDir: join(tempDir, "agent"),
			authStorage,
			model: faux.getModel(),
			sessionManager: SessionManager.open(sessionFile, join(tempDir, "sessions")),
			settingsManager: SettingsManager.create(join(tempDir, "project"), join(tempDir, "agent")),
		});
		return { session, faux };
	}

	// The shapes a run left behind when it refused the second reply after saving it.
	it.each([
		["reused", "call_0"],
		["omitted", ""],
	])("opens a session whose ids were %s, and continues it", async (_label, id) => {
		const file = author([
			user("list"),
			calls(id),
			result(id),
			fauxAssistantMessage("listed"),
			user("again"),
			calls(id),
			user("still there?"),
		]);

		const { session, faux } = await open(file);
		const messages = session.agent.state.messages;

		expect(inspectTranscriptIntegrity(messages).issues).toEqual([]);
		const ids = callIds(messages);
		expect(new Set(ids).size).toBe(2);
		expect(ids.every((value) => value.length > 0)).toBe(true);
		const results = messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
		expect(results.map((entry) => entry.toolCallId)).toEqual(ids);
		expect(results[1]?.isError).toBe(true);
		faux.setResponses([fauxAssistantMessage("yes")]);
		await session.prompt("continue");
		expect(session.agent.state.errorMessage).toBeUndefined();
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		session.dispose();
		// Loading again gives the same ids, so the provider's cached prefix survives a reload.
		expect(callIds(SessionManager.open(file, join(tempDir, "sessions")).buildSessionContext().messages)).toEqual(ids);
	});

	it("keeps a reused id across a compaction boundary, which the run that saved it never saw twice", () => {
		const manager = SessionManager.inMemory(join(tempDir, "project"));
		const append = (message: AgentMessage) =>
			manager.appendMessage(message as Parameters<typeof manager.appendMessage>[0]);
		append(user("first"));
		append(calls("call_0"));
		append(result("call_0"));
		const kept = append(user("second"));
		manager.appendCompaction("read a.ts", kept, 100);
		append(calls("call_0"));
		append(result("call_0"));

		expect(callIds(manager.buildSessionContext().messages)).toEqual(["call_0"]);
	});
});
