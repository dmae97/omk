import type { AgentMessage } from "omk-agent-core";
import { describe, expect, it } from "vitest";
import { applyTieredObservationCompaction } from "../src/core/compaction/tiered-observation-compaction.ts";

const FILE_BODY = "const a = 1;\n".repeat(60);
const FAILURE = "FAIL 3 tests\nexit 1";

function step(id: string, name: string, args: Record<string, unknown>, text: string, isError = false): AgentMessage[] {
	return [
		{ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" },
		{ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError },
	] as unknown as AgentMessage[];
}

function firstResultText(messages: AgentMessage[]): string {
	const result = applyTieredObservationCompaction(messages).messages[1] as { content: { text: string }[] };
	return result.content[0].text;
}

describe("tiered compaction only supersedes a result with a real replacement", () => {
	const read = step("r1", "read", { path: "/x/a.ts" }, FILE_BODY);

	it.each([
		["edit", "Could not find the exact text"],
		["read", "EACCES: permission denied"],
	])("keeps a read when a later %s of the file fails", (tool, error) => {
		expect(firstResultText([...read, ...step("t2", tool, { path: "/x/a.ts" }, error, true)])).toBe(FILE_BODY);
	});

	it("still folds a read after a successful edit", () => {
		expect(firstResultText([...read, ...step("e1", "edit", { path: "/x/a.ts" }, "ok")])).not.toBe(FILE_BODY);
	});

	it.each([
		["another test file", "npx vitest --run test/a.test.ts", "npx vitest --run test/b.test.ts"],
		["an ignored exit code", "npm test", "npm test || true"],
		["another package", "cd /p && npm test", "cd /q && npm test"],
	])("keeps a failure when the later pass is %s", (_name, failed, passed) => {
		const messages = [
			...step("b1", "bash", { command: failed }, FAILURE, true),
			...step("b2", "bash", { command: passed }, "ok"),
		];
		expect(firstResultText(messages)).toBe(FAILURE);
	});

	it("still clears a failure once the same command passes", () => {
		const messages = [
			...step("b1", "bash", { command: "cd /p &&  npm test" }, FAILURE, true),
			...step("b2", "bash", { command: "cd /p && npm test" }, "ok"),
		];
		expect(firstResultText(messages)).toContain("TIER_1_RESOLVED");
	});
});
