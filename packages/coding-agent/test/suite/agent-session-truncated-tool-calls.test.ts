import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResultMessage } from "omk-ai";
import { fauxAssistantMessage, fauxToolCall } from "omk-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "../../src/core/tools/index.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

const CONFIG = "line1\nline2\nline3\n";
const APP = "alpha\nbravo\ncharlie\n";

/** A reply the provider cut at its output limit: the last argument of each call is incomplete. */
function cutReply(prefix: string) {
	return fauxAssistantMessage(
		[
			fauxToolCall("write", { path: "config.txt", content: "line1\nli" }, { id: `${prefix}-write` }),
			fauxToolCall(
				"edit",
				{ path: "app.ts", edits: [{ oldText: "bravo\ncharlie", newText: "BRAVO\nCHAR" }] },
				{ id: `${prefix}-edit` },
			),
			// The model meant data.csv.bak.
			fauxToolCall("bash", { command: "rm -f data.csv" }, { id: `${prefix}-bash` }),
		],
		{ stopReason: "length" },
	);
}

function toolResults(harness: Harness): ToolResultMessage[] {
	return harness.session.messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
}

describe("a reply cut at the output limit", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function workspace(toolExecution: "parallel" | "sequential"): Promise<Harness> {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.agent.toolExecution = toolExecution;
		// The session's own bash runs sandboxed to the repository; these run in the temp directory.
		const dir = harness.tempDir;
		harness.session.agent.state.tools = [
			createReadTool(dir),
			createWriteTool(dir),
			createEditTool(dir),
			createBashTool(dir),
		];
		writeFileSync(join(harness.tempDir, "config.txt"), CONFIG);
		writeFileSync(join(harness.tempDir, "app.ts"), APP);
		writeFileSync(join(harness.tempDir, "data.csv"), "rows");
		return harness;
	}

	function expectUntouched(harness: Harness): void {
		expect(existsSync(join(harness.tempDir, "data.csv")), "data.csv survives the cut rm").toBe(true);
		expect(readFileSync(join(harness.tempDir, "config.txt"), "utf8")).toBe(CONFIG);
		expect(readFileSync(join(harness.tempDir, "app.ts"), "utf8")).toBe(APP);
	}

	it.each(["parallel", "sequential"] as const)(
		"runs none of its %s tool calls and asks the model for smaller ones",
		async (toolExecution) => {
			const harness = await workspace(toolExecution);
			harness.setResponses([cutReply("first"), fauxAssistantMessage("done")]);

			await harness.session.prompt("rewrite the files");

			expectUntouched(harness);
			const results = toolResults(harness);
			expect(results.map((result) => [result.toolCallId, result.isError])).toEqual([
				["first-write", true],
				["first-edit", true],
				["first-bash", true],
			]);
			for (const result of results) {
				const text = getMessageText(result);
				expect(text).toContain("output limit");
				expect(text).toContain("Nothing ran");
				expect(text).toContain("smaller");
			}
			expect(getMessageText(harness.session.messages.at(-1))).toBe("done");
		},
	);

	it("ends the run with a visible error after three cut replies in a row, and the session stays usable", async () => {
		const harness = await workspace("parallel");
		harness.setResponses([cutReply("one"), cutReply("two"), cutReply("three"), cutReply("four")]);

		await harness.session.prompt("rewrite the files");

		expectUntouched(harness);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(toolResults(harness)).toHaveLength(9);
		expect(harness.session.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: expect.stringContaining("3 replies in a row were cut off"),
		});
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(harness.session.lastTermination?.kind).not.toBe("completed");

		harness.setResponses([fauxAssistantMessage("smaller this time")]);
		await harness.session.prompt("try again");
		expect(getMessageText(harness.session.messages.at(-1))).toBe("smaller this time");
	});

	it("counts only cut replies that follow each other", async () => {
		const harness = await workspace("parallel");
		harness.setResponses([
			cutReply("one"),
			cutReply("two"),
			fauxAssistantMessage(fauxToolCall("read", { path: "config.txt" }), { stopReason: "toolUse" }),
			cutReply("three"),
			cutReply("four"),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("rewrite the files");

		expectUntouched(harness);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(getMessageText(harness.session.messages.at(-1))).toBe("done");
	});
});
