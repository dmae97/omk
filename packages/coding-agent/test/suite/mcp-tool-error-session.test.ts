import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createToolCircuitBreakerExtension } from "../../src/core/tool-circuit-breaker-extension.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const FAKE_SERVER = join(dirname(fileURLToPath(import.meta.url)), "../mcp/fake-server.mjs");

const harnesses: Harness[] = [];
afterEach(async () => {
	while (harnesses.length) {
		const harness = harnesses.pop();
		await harness?.session.close();
		harness?.cleanup();
	}
});

async function mcpSession(extensionFactories: ExtensionFactory[] = []): Promise<Harness> {
	const harness = await createHarness({ extensionFactories });
	harnesses.push(harness);
	await harness.session.attachMcpServers({
		servers: [
			{
				name: "demo",
				command: process.execPath,
				args: [FAKE_SERVER],
				env: { FAKE_MCP_MODE: "ok" },
				inheritEnv: false,
			},
		],
	});
	harness.session.setActiveToolsByName([...harness.session.getActiveToolNames(), "demo__echo", "demo__fail"]);
	return harness;
}

/** Calls `demo__fail` `count` times, recording the tool results each provider request carries. */
async function callFailingTool(harness: Harness, count: number): Promise<ToolResultMessage[]> {
	const sent: ToolResultMessage[] = [];
	const respond = (context: Context) => {
		const last = context.messages.at(-1);
		if (last?.role === "toolResult") sent.push(last);
		return fauxAssistantMessage([fauxToolCall("demo__fail", {})], { stopReason: "toolUse" });
	};
	harness.setResponses([
		...Array.from({ length: count }, () => respond),
		(context: Context) => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult") sent.push(last);
			return fauxAssistantMessage("done");
		},
	]);
	await harness.session.prompt("call the failing tool");
	return sent;
}

describe("MCP tool failures in a session", () => {
	it("reach the provider and extensions as errors, with the server's message", async () => {
		const seen: boolean[] = [];
		const observe: ExtensionFactory = (omk) => {
			omk.on("tool_result", (event) => {
				seen.push(event.isError);
				return undefined;
			});
		};
		const harness = await mcpSession([observe]);

		const sent = await callFailingTool(harness, 1);

		expect(sent.map((result) => result.isError)).toEqual([true]);
		expect(getMessageText(sent[0])).toBe("tool exploded");
		expect(sent[0]?.details).toMatchObject({ server: "demo", tool: "fail" });
		expect(seen).toEqual([true]);
	});

	it("are errors even when no extension listens to tool results", async () => {
		const harness = await mcpSession();

		const sent = await callFailingTool(harness, 1);

		expect(sent.map((result) => result.isError)).toEqual([true]);
	});

	it("trip the circuit breaker", async () => {
		const harness = await mcpSession([createToolCircuitBreakerExtension({ env: { OMK_TOOL_CIRCUIT_BREAKER: "1" } })]);

		const sent = await callFailingTool(harness, 5);

		expect(getMessageText(sent[4])).toContain("circuit breaker open");
	});

	it("leave a successful MCP call unflagged", async () => {
		const harness = await mcpSession();
		let echoed: ToolResultMessage | undefined;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("demo__echo", { message: "hi" })], { stopReason: "toolUse" }),
			(context: Context) => {
				const last = context.messages.at(-1);
				if (last?.role === "toolResult") echoed = last;
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("echo");

		expect(echoed).toMatchObject({ isError: false, toolName: "demo__echo" });
	});
});
