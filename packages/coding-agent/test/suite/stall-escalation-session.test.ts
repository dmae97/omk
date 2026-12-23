import type { AgentTool } from "omk-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "omk-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createAutoEscalationExtension } from "../../src/core/harness-loop/index.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

const FAILURE = "AssertionError: expected 1 to equal 2\n    at run (test/x.test.ts:5:3)\n\nCommand exited with code 1";

/** A `bash` stand-in that fails like the real tool for the given commands. */
function shellTool(failing: readonly string[]): AgentTool {
	return {
		name: "bash",
		label: "bash",
		description: "Run a command",
		parameters: Type.Object({ command: Type.String() }),
		async execute(_toolCallId, args) {
			const { command } = args as { command: string };
			if (failing.includes(command)) throw new Error(FAILURE);
			return { content: [{ type: "text", text: "ok" }], details: {} };
		},
	};
}

const bash = (command: string) => fauxToolCall("bash", { command });
const turn = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });

async function escalationSession(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({
		tools: [shellTool(["npm test"])],
		...options,
		extensionFactories: [createAutoEscalationExtension({ env: { OMK_AUTO_ESCALATION: "1" } })],
	});
	harnesses.push(harness);
	return harness;
}

/** Everything the session added to the conversation besides the model's replies and tool results. */
function injected(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user" || message.role === "custom")
		.map((message) => getMessageText(message));
}

describe("auto escalation in a session", () => {
	it("sends nothing and starts no further request when the user aborts the stalling turn", async () => {
		let waiting = (): void => {};
		const waitStarted = new Promise<void>((resolve) => {
			waiting = resolve;
		});
		const wait: AgentTool = {
			name: "wait",
			label: "wait",
			description: "Waits until cancelled",
			parameters: Type.Object({}),
			async execute(_toolCallId, _args, signal) {
				waiting();
				await new Promise<void>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
				});
				return { content: [], details: {} };
			},
		};
		const harness = await escalationSession({ tools: [shellTool(["npm test"]), wait] });
		harness.setResponses([
			turn(bash("npm test")),
			turn(bash("npm test"), fauxToolCall("wait", {})),
			fauxAssistantMessage("must not be requested"),
		]);

		const run = harness.session.prompt("fix the test");
		await waitStarted;
		// What Esc does in the TUI.
		harness.session.clearQueue();
		await harness.session.abort();
		await run;

		expect(harness.faux.state.callCount).toBe(2);
		expect(injected(harness)).toEqual(["fix the test"]);
	});
});
