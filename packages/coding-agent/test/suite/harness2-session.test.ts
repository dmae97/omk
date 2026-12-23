import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { createHarness2Extension, HARNESS2_ENV } from "../../src/core/harness2/harness2-extension.ts";
import { createBashTool } from "../../src/core/tools/bash.ts";
import { createHarness, type Harness } from "./harness.ts";

let agentDir = "";
const harnesses: Harness[] = [];

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "omk-harness2-session-"));
});
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
	rmSync(agentDir, { recursive: true, force: true });
});

/** Runs one real session with the real bash tool and returns the system prompt of every request. */
async function runSession(prompts: readonly (string | undefined)[], extra: ExtensionFactory[] = []): Promise<string[]> {
	const seen: string[] = [];
	const harness = await createHarness({
		tools: [createBashTool(agentDir)],
		extensionFactories: [createHarness2Extension({ env: { [HARNESS2_ENV]: "1" }, agentDir }), ...extra],
	});
	harnesses.push(harness);
	const reply =
		(message: AssistantMessage) =>
		(context: { systemPrompt?: string }): AssistantMessage => {
			// Every session of this suite has its own directory, and the prompt names it.
			seen.push((context.systemPrompt ?? "").replaceAll(harness.tempDir, "<cwd>"));
			return message;
		};
	for (const command of prompts) {
		if (command) harness.appendResponses([reply(fauxAssistantMessage([fauxToolCall("bash", { command })]))]);
		harness.appendResponses([reply(fauxAssistantMessage("done"))]);
		await harness.session.prompt("go");
	}
	return seen;
}

describe("Harness2 in a real session", () => {
	it("names a program that was missing in one session in the prompt of the next, and drops it once it works", async () => {
		const [untouched] = await runSession([undefined]);
		const first = await runSession(["omk-no-such-program --version", "omk-no-such-program"]);
		expect(new Set(first)).toEqual(new Set([untouched]));

		const second = await runSession([undefined, undefined]);
		expect(second[0]).toBe(
			`${untouched}\n\n<environment_limits>\nSeen on this machine in earlier sessions. Avoid these unless you know they changed.\n- bash: not installed: omk-no-such-program\n</environment_limits>`,
		);
		expect(second[1]).toBe(second[0]);

		await runSession(["omk-no-such-program() { true; }; omk-no-such-program"]);
		expect(await runSession([undefined])).toEqual([untouched]);
	});

	it("learns from a call that a policy blocked before it ran", async () => {
		const policy: ExtensionFactory = (omk) => {
			omk.on("tool_call", () => ({ block: true, reason: "'tmux' is not in the shell allowlist." }));
		};
		await runSession(["tmux -V"], [policy]);
		const [prompt] = await runSession([undefined]);
		expect(prompt).toContain("- bash: allowlist refuses: tmux");
	});
});
