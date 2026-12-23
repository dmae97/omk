import type { AgentTool } from "omk-agent-core";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "omk-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createToolCircuitBreakerExtension } from "../../src/core/tool-circuit-breaker-extension.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

/** `hang` only ends when the call is cancelled, by its timeout or by the user. */
type Outcome = "error" | "ok" | "hang";

function remoteTool(script: readonly Outcome[], timeoutMs: number, onHang: () => void = () => {}) {
	let executions = 0;
	const tool: AgentTool = {
		name: "remote_fetch",
		label: "remote_fetch",
		description: "A flaky remote tool",
		parameters: Type.Object({ n: Type.Number() }),
		timeoutMs,
		async execute(_toolCallId, _args, signal) {
			const outcome = script[executions] ?? "ok";
			executions += 1;
			if (outcome === "error") throw new Error("ECONNREFUSED");
			if (outcome === "hang") {
				onHang();
				await new Promise<void>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
				});
			}
			return { content: [{ type: "text", text: "recovered" }], details: {} };
		},
	};
	return { tool, executions: () => executions };
}

const callRemote = (n: number) =>
	fauxAssistantMessage([fauxToolCall("remote_fetch", { n })], { stopReason: "toolUse" });
const calls = (count: number) => [
	...Array.from({ length: count }, (_, n) => callRemote(n)),
	fauxAssistantMessage("done"),
];

async function breakerSession(tool: AgentTool, ...after: ExtensionFactory[]): Promise<Harness> {
	const harness = await createHarness({
		tools: [tool],
		extensionFactories: [createToolCircuitBreakerExtension({ env: { OMK_TOOL_CIRCUIT_BREAKER: "1" } }), ...after],
	});
	harnesses.push(harness);
	return harness;
}

function toolResultTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message): message is ToolResultMessage => message.role === "toolResult")
		.map((message) => getMessageText(message));
}

describe("tool circuit breaker in a session", () => {
	it("counts timeouts as failures and blocks a tool that keeps timing out", async () => {
		const remote = remoteTool(Array<Outcome>(5).fill("hang"), 100);
		const harness = await breakerSession(remote.tool);
		harness.setResponses(calls(5));

		await harness.session.prompt("fetch");

		expect(remote.executions()).toBe(4);
		expect(toolResultTexts(harness)[4]).toContain("circuit breaker open");
	});

	it("probes again after the recovery probe itself timed out", async () => {
		// Calls 1-4 fail and open it, 5 is blocked, 6 probes and times out, 7 is blocked, 8 probes again.
		const remote = remoteTool(["error", "error", "error", "error", "hang", "ok"], 100);
		const harness = await breakerSession(remote.tool);
		harness.setResponses(calls(8));

		await harness.session.prompt("fetch");

		const results = toolResultTexts(harness);
		expect(remote.executions()).toBe(6);
		expect(results[6]).toContain("circuit breaker open");
		expect(results[7]).toBe("recovered");
	});

	it("probes again after another handler blocked the recovery probe", async () => {
		const remote = remoteTool(["error", "error", "error", "error"], 0);
		const blockSixthCall: ExtensionFactory = (omk) => {
			omk.on("tool_call", (event) =>
				(event.input as { n: number }).n === 5 ? { block: true, reason: "blocked elsewhere" } : undefined,
			);
		};
		const harness = await breakerSession(remote.tool, blockSixthCall);
		harness.setResponses(calls(7));

		await harness.session.prompt("fetch");

		const results = toolResultTexts(harness);
		expect(results[5]).toContain("blocked elsewhere");
		expect(results[6]).toBe("recovered");
		expect(remote.executions()).toBe(5);
	});

	it("probes again after the user aborted the recovery probe", async () => {
		let probeRunning = (): void => {};
		const probeStarted = new Promise<void>((resolve) => {
			probeRunning = resolve;
		});
		const remote = remoteTool(["error", "error", "error", "error", "hang"], 0, () => probeRunning());
		const harness = await breakerSession(remote.tool);
		harness.setResponses(calls(6));

		const run = harness.session.prompt("fetch");
		await probeStarted;
		await harness.session.abort();
		await run;
		// An extension continuation keeps the breaker's state; only user input resets it.
		harness.setResponses([callRemote(9), fauxAssistantMessage("done")]);
		await harness.session.sendUserMessage("continue");

		expect(toolResultTexts(harness).at(-1)).toBe("recovered");
		expect(remote.executions()).toBe(6);
	});
});
