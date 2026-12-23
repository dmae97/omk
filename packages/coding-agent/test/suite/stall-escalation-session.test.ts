import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "omk-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "omk-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createAutoEscalationExtension, HARNESS_ESCALATION_EVENT } from "../../src/core/harness-loop/index.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import type { ExtensionFactory } from "../../src/index.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const harnesses: Harness[] = [];
const dirs: string[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
	while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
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
	const escalation = createAutoEscalationExtension({
		env: { OMK_AUTO_ESCALATION: "1", OMK_ESCALATION_MODEL: "other/strong-model" },
	});
	const harness = await createHarness({
		tools: [shellTool(["npm test"])],
		...options,
		extensionFactories: [escalation, ...(options.extensionFactories ?? [])],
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

/** Injected messages that no user typed. */
function advisories(harness: Harness, ...typed: string[]): string[] {
	return injected(harness).filter((text) => !typed.includes(text));
}

/** One prompt that runs the given tool turns and ends with a text answer. */
async function promptWith(harness: Harness, prompt: string, ...turns: ReturnType<typeof turn>[]): Promise<void> {
	harness.setResponses([...turns, fauxAssistantMessage("answer"), fauxAssistantMessage("after advisory")]);
	await harness.session.prompt(prompt);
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

	it("advises once per stall and stays quiet on later prompts", async () => {
		const harness = await escalationSession();
		await promptWith(harness, "fix the test", turn(bash("npm test")), turn(bash("npm test")));
		expect(advisories(harness, "fix the test")).toHaveLength(1);

		const before = harness.faux.state.callCount;
		for (const prompt of ["why?", "and now?", "ok"]) await promptWith(harness, prompt);

		expect(harness.faux.state.callCount).toBe(before + 3);
		expect(advisories(harness, "fix the test", "why?", "and now?", "ok")).toHaveLength(1);
	});

	it("starts over on a new user prompt", async () => {
		const harness = await escalationSession();

		await promptWith(harness, "fix the test", turn(bash("npm test")));
		await promptWith(harness, "try again", turn(bash("npm test")));

		expect(advisories(harness, "fix the test", "try again")).toEqual([]);
	});

	it("starts over when the model changes", async () => {
		const switching: { harness?: Harness } = {};
		const switchModel: AgentTool = {
			name: "switch_model",
			label: "switch_model",
			description: "Switches the session model",
			parameters: Type.Object({}),
			async execute() {
				const second = switching.harness?.getModel("second");
				if (second) await switching.harness?.session.setModel(second);
				return { content: [{ type: "text", text: "switched" }], details: {} };
			},
		};
		const harness = await escalationSession({
			tools: [shellTool(["npm test"]), switchModel],
			models: [{ id: "first" }, { id: "second" }],
		});
		switching.harness = harness;

		await promptWith(
			harness,
			"go",
			turn(bash("npm test")),
			turn(fauxToolCall("switch_model", {})),
			turn(bash("npm test")),
		);

		expect(harness.session.model?.id).toBe("second");
		expect(advisories(harness, "go")).toEqual([]);
	});

	it("keeps a failing check through commands that are not that check", async () => {
		const harness = await escalationSession();

		await promptWith(
			harness,
			"go",
			turn(bash("npm test")),
			turn(bash("ls")),
			turn(bash("npm run lint")),
			turn(bash("npm test 2>&1 | tail -20")),
			turn(bash("npm test")),
		);

		expect(advisories(harness, "go")).toHaveLength(1);
	});

	it("forgets a check once that check passes", async () => {
		const failing = ["npm test"];
		const fix: AgentTool = {
			name: "fix",
			label: "fix",
			description: "Fixes and later breaks the test again",
			parameters: Type.Object({ broken: Type.Boolean() }),
			async execute(_toolCallId, args) {
				failing.length = 0;
				if ((args as { broken: boolean }).broken) failing.push("npm test");
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const harness = await escalationSession({ tools: [shellTool(failing), fix] });

		await promptWith(
			harness,
			"go",
			turn(bash("npm test")),
			turn(fauxToolCall("fix", { broken: false })),
			turn(bash("npm test")),
			turn(fauxToolCall("fix", { broken: true })),
			turn(bash("npm test")),
		);

		expect(advisories(harness, "go")).toEqual([]);
	});

	it("does not treat searches that find nothing as failing checks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omk-escalation-"));
		dirs.push(dir);
		writeFileSync(join(dir, "a.txt"), "hello\n");
		writeFileSync(join(dir, "run_tests.sh"), "echo ok\n");
		const harness = await escalationSession({ tools: [createBashTool(dir)] });

		await promptWith(
			harness,
			"look",
			turn(bash("grep -r fooSymbol .")),
			turn(bash("grep -r barSymbol .")),
			turn(bash("bash ./run_tests.sh | grep FAIL")),
			turn(bash("bash ./run_tests.sh | grep FAIL")),
		);

		expect(advisories(harness, "look")).toEqual([]);
	});

	it("tells the model what is stuck and leaves the model switch to listeners of the event", async () => {
		const events: unknown[] = [];
		const listen: ExtensionFactory = (omk) => {
			omk.events.on(HARNESS_ESCALATION_EVENT, (event) => {
				events.push(event);
			});
		};
		const harness = await escalationSession({ extensionFactories: [listen] });
		let request: Context | undefined;
		harness.setResponses([
			turn(bash("npm test")),
			turn(bash("npm test")),
			(context: Context) => {
				request = context;
				return fauxAssistantMessage("answer");
			},
		]);

		await harness.session.prompt("fix the test");

		const notice = "Stall detected: `npm test` has failed 2 times with the same error.";
		expect(harness.session.messages.filter((message) => message.role === "custom")).toMatchObject([
			{ customType: "harness-escalation", display: true },
		]);
		const [advice] = advisories(harness, "fix the test");
		expect(advice).toContain(notice);
		expect(advice).not.toContain("Switch to");
		expect(JSON.stringify(request?.messages)).toContain(notice);
		expect(harness.session.model?.id).toBe(harness.getModel().id);
		expect(events).toMatchObject([{ kind: "escalate", toModel: { provider: "other", id: "strong-model" } }]);
	});
});
