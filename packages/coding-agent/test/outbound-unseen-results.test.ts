import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applySessionOutboundContext, ObservationMasker } from "../src/core/compaction/observation-masking.ts";

const model = { provider: "anthropic", id: "claude-opus", api: "anthropic-messages", contextWindow: 1_000_000 };
const session = { getBranch: () => [], getSessionId: () => "unseen-results" };

function batch(count: number, bytes: number, turn: number, isError = false): AgentMessage[] {
	const ids = Array.from({ length: count }, (_, i) => `t${turn}_${i}`);
	return [
		{
			role: "assistant",
			content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: `/x/${id}.ts` } })),
			timestamp: turn,
		},
		...ids.map((id) => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: `${id} line\n`.repeat(Math.ceil(bytes / (id.length + 6))) }],
			isError,
			timestamp: turn,
		})),
	] as unknown as AgentMessage[];
}

function project(messages: AgentMessage[], env: NodeJS.ProcessEnv): AgentMessage[] {
	return applySessionOutboundContext(new ObservationMasker(), messages, session as never, model as never, env);
}

describe("outbound context keeps tool results the model has not seen", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "omk-unseen-"));
		vi.stubEnv("TMPDIR", dir);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	});

	const mask = { OMK_COMPACT_MASK_STALE_TOOL_OUTPUT: "1" };
	const tiered = { OMK_TIERED_COMPACTION: "1" };
	it.each([
		["masking, 12 parallel results", mask, 12, 2_000, false],
		["tiered, one 13 KB result", tiered, 1, 13_000, false],
		["tiered, one 13 KB failure", tiered, 1, 13_000, true],
		["both, 12 parallel 13 KB results", { ...mask, ...tiered }, 12, 13_000, false],
	])("%s", (_name, env, count, bytes, isError) => {
		const messages = batch(count, bytes, 1, isError);
		expect(project(messages, env)).toEqual(messages);
	});

	it.each(["error", "aborted"])("does not count an %s reply as an answer", (stopReason) => {
		const reply = { role: "assistant", content: [], stopReason, timestamp: 2 } as unknown as AgentMessage;
		const messages = [...batch(1, 13_000, 1), reply];
		expect(project(messages, tiered)[1]).toEqual(messages[1]);
	});

	it("lets frontier overflow pruning cut unseen results that do not fit the window", () => {
		const messages = batch(12, 13_000, 1);
		const env = { ...mask, OMK_FRONTIER_HARNESS: "1" };
		const small = { provider: "openai", id: "gpt-5.4", contextWindow: 12_000 };
		const out = applySessionOutboundContext(new ObservationMasker(), messages, session as never, small as never, env);
		expect(JSON.stringify(out).length).toBeLessThan(JSON.stringify(messages).length / 2);
	});

	it("compacts unseen results when keeping them would overflow a small window", () => {
		const messages = batch(4, 13_000, 1);
		const small = { ...model, contextWindow: 12_000 };
		const both = { ...mask, ...tiered };
		const out = applySessionOutboundContext(
			new ObservationMasker(),
			messages,
			session as never,
			small as never,
			both,
		);
		expect(JSON.stringify(out).length / 4).toBeLessThan(small.contextWindow);
	});

	it("still compacts a result once the model has answered it", () => {
		const messages = [...batch(1, 13_000, 1), ...batch(1, 13_000, 2)];
		const out = project(messages, tiered);
		expect(JSON.stringify(out[1]).length).toBeLessThan(4_000);
		expect(out[3]).toEqual(messages[3]);
	});
});
