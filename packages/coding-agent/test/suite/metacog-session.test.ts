import type { AgentTool } from "omk-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "omk-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createMetacogExtension } from "../../src/core/extensions/builtin/metacog.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function metacogSession(tools: AgentTool[]): Promise<Harness> {
	const harness = await createHarness({ tools, extensionFactories: [createMetacogExtension()] });
	harnesses.push(harness);
	return harness;
}

/** One prompt answered in text; returns the provider request it made. */
async function ask(harness: Harness, prompt: string): Promise<Context> {
	let request: Context | undefined;
	harness.setResponses([
		(context: Context) => {
			request = context;
			return fauxAssistantMessage("ok");
		},
	]);
	await harness.session.prompt(prompt);
	if (!request) throw new Error("no provider request");
	return request;
}

describe("metacog monitor in a session", () => {
	it("does not count calls the user cancelled as tool failures", async () => {
		let started = (): void => {};
		const slowBuild: AgentTool = {
			name: "slow_build",
			label: "slow_build",
			description: "Builds until cancelled",
			parameters: Type.Object({}),
			async execute(_toolCallId, _args, signal) {
				started();
				await new Promise<void>((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
				});
				return { content: [], details: {} };
			},
		};
		const harness = await metacogSession([slowBuild]);
		for (const prompt of ["build", "build again"]) {
			const running = new Promise<void>((resolve) => {
				started = resolve;
			});
			harness.setResponses([fauxAssistantMessage([fauxToolCall("slow_build", {})], { stopReason: "toolUse" })]);
			const run = harness.session.prompt(prompt);
			await running;
			await harness.session.abort();
			await run;
		}

		const request = await ask(harness, "what happened?");

		expect(JSON.stringify(request)).not.toContain("Metacog Monitor");
	});
});
