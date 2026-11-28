import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, AgentMessage } from "omk-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCounterForMode } from "../src/core/context-budget-token-counter.ts";
import { computeHardPromptInputLimit, estimateContextInputTokens } from "../src/core/prompt-budget.ts";
import { SessionMemory } from "../src/core/session-memory.ts";
import { memoryContextPair } from "../src/core/verified-memory-context.ts";
import { VerifiedMemoryStore } from "../src/core/verified-memory-store.ts";

describe.skipIf(process.platform === "win32")(
	"N27: memory freshness decay wired through SessionMemory -> memoryContextPair -> selectMemoryContext",
	() => {
		let root: string;
		const prevSelection = process.env.OMK_MEMORY_SELECTION;
		const prevEnabled = process.env.OMK_VERIFIED_MEMORY;

		beforeEach(() => {
			root = realpathSync(mkdtempSync(join(tmpdir(), "omk-n27-decay-")));
			writeFileSync(
				join(root, "policy.md"),
				`${[
					"auth token refresh policy v1 legacy rotation rule",
					"auth token refresh policy v2 current rotation rule",
				].join("\n")}\n`,
			);
		});

		afterEach(() => {
			vi.restoreAllMocks();
			if (prevSelection === undefined) delete process.env.OMK_MEMORY_SELECTION;
			else process.env.OMK_MEMORY_SELECTION = prevSelection;
			if (prevEnabled === undefined) delete process.env.OMK_VERIFIED_MEMORY;
			else process.env.OMK_VERIFIED_MEMORY = prevEnabled;
			rmSync(root, { recursive: true, force: true });
		});

		it("applies freshness decay in SessionMemory.enrich() v2 path and prefers fresher records at equal token cost", async () => {
			const counter = createTokenCounterForMode("fallback");
			const store = new VerifiedMemoryStore(root);
			const baseNow = Date.now();

			expect(store.remember({ path: "policy.md", startLine: 1, endLine: 1 }).verdict).toBe("accept");
			expect(store.remember({ path: "policy.md", startLine: 2, endLine: 2 }).verdict).toBe("accept");
			const [r1, r2] = store.retrieve().records;

			// Construct two equal-lexical-match records with distinct ages (older has lexicographically smaller id)
			const agingRec = {
				...r1,
				id: "00000000-0000-4000-8000-000000000001",
				createdAt: baseNow - 9_500,
				expiresAt: baseNow + 500,
			};
			const freshRec = {
				...r2,
				id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
				createdAt: baseNow - 500,
				expiresAt: baseNow + 9_500,
			};

			// Measure single-record vs two-record JSON pair token budgets
			const oneOnly = memoryContextPair([freshRec], 2048, "auth token refresh policy", counter, "test-model", {
				mode: "v2",
				nowMs: baseNow,
			});
			const twoOnly = memoryContextPair(
				[agingRec, freshRec],
				2048,
				"auth token refresh policy",
				counter,
				"test-model",
				{
					mode: "v2",
					nowMs: baseNow,
				},
			);
			expect(oneOnly.selected).toBe(1);
			expect(twoOnly.selected).toBe(2);
			const singlePairTokens = counter.countText(JSON.stringify(oneOnly.messages), "test-model").tokens;
			const twoPairTokens = counter.countText(JSON.stringify(twoOnly.messages), "test-model").tokens;
			expect(twoPairTokens).toBeGreaterThan(singlePairTokens);

			// Compare decay OFF (nowMs omitted -> weight 1, tie-breaks by smaller id -> agingRec)
			// vs decay ON (nowMs provided -> fresher record wins at same token budget)
			const withoutDecay = memoryContextPair(
				[agingRec, freshRec],
				singlePairTokens + 5,
				"auth token refresh policy",
				counter,
				"test-model",
				{ mode: "v2" },
			);
			const withDecay = memoryContextPair(
				[agingRec, freshRec],
				singlePairTokens + 5,
				"auth token refresh policy",
				counter,
				"test-model",
				{ mode: "v2", nowMs: baseNow },
			);
			const tokensWithoutDecay = counter.countText(JSON.stringify(withoutDecay.messages), "test-model").tokens;
			const tokensWithDecay = counter.countText(JSON.stringify(withDecay.messages), "test-model").tokens;

			expect(JSON.stringify(withoutDecay.messages)).toContain(agingRec.id);
			expect(JSON.stringify(withDecay.messages)).toContain(freshRec.id);
			expect(JSON.stringify(withDecay.messages)).not.toContain(agingRec.id);
			expect(Math.abs(tokensWithDecay - tokensWithoutDecay)).toBeLessThanOrEqual(5);

			// End-to-end verification through SessionMemory.enrich() with OMK_MEMORY_SELECTION=v2
			process.env.OMK_VERIFIED_MEMORY = "1";
			process.env.OMK_MEMORY_SELECTION = "v2";
			vi.spyOn(Date, "now").mockReturnValue(baseNow);
			vi.spyOn(VerifiedMemoryStore.prototype, "retrieve").mockReturnValue({
				records: [agingRec, freshRec],
				omitted: 0,
			});

			const baseMessages: AgentMessage[] = [
				{ role: "user", content: [{ type: "text", text: "Check auth token refresh policy" }], timestamp: baseNow },
			];
			const beforeTokens = estimateContextInputTokens({
				systemPrompt: "",
				messages: baseMessages,
				tools: [],
				modelId: "test-model",
				tokenCounter: counter,
			}).totalTokens;

			// Pick configuredMax so SessionMemory budget = maxInputTokens - beforeTokens fits 1 JSON pair but NOT 2
			const targetHardLimit = beforeTokens + singlePairTokens + 5;
			let configuredMax = targetHardLimit;
			while (
				computeHardPromptInputLimit({
					contextWindow: 100_000,
					configuredMaxPromptTokens: configuredMax,
					modelMaxTokens: 0,
				}).maxInputTokens < targetHardLimit
			) {
				configuredMax += 1;
			}
			const actualBudget =
				computeHardPromptInputLimit({
					contextWindow: 100_000,
					configuredMaxPromptTokens: configuredMax,
					modelMaxTokens: 0,
				}).maxInputTokens - beforeTokens;
			expect(actualBudget).toBeGreaterThanOrEqual(singlePairTokens);
			expect(actualBudget).toBeLessThan(twoPairTokens);

			const agent = {
				state: {
					systemPrompt: "",
					tools: [],
					model: { id: "test-model", contextWindow: 100_000, maxTokens: 0 },
				},
				transformContext: undefined,
			} as unknown as Agent;

			const sessionMemory = new SessionMemory(
				agent,
				root,
				() => ({
					queryContext: "auth token refresh policy",
					tokenCounter: counter,
					maxPromptTokens: configuredMax,
				}),
				(_msgs, window) => window,
			);

			try {
				const enriched = await agent.transformContext!(baseMessages);
				expect(sessionMemory.status.state).toBe("ready");
				const addedJson = JSON.stringify(enriched.slice(baseMessages.length));
				expect(addedJson).toContain(freshRec.id);
				expect(addedJson).not.toContain(agingRec.id);
			} finally {
				sessionMemory.close();
			}
		});
	},
);
