import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PairedBlock, PromotionPolicy } from "../src/core/performance-upgrade/promotion-gate.ts";
import { runRsiGenerationCycle } from "../src/core/performance-upgrade/rsi-generation-cycle.ts";

const POLICY: PromotionPolicy = {
	capMs: 1_000,
	minLatencyGainMs: 50,
	successMargin: 0.2,
	falseCompletionMargin: 0.2,
};

function pairedBlocks(count: number, baseMs: number, candMs: number, candSuccess = true): PairedBlock[] {
	return Array.from({ length: count }, (_, idx) => ({
		blockId: `blk-${idx + 1}`,
		order: idx % 2 === 0 ? "01" : "10",
		baseline: { latencyMs: baseMs, success: true, falseCompletion: false },
		candidate: { latencyMs: candMs, success: candSuccess, falseCompletion: false },
	}));
}

describe("P1-1: single-generation closed-loop RSI cycle", () => {
	let workspace: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "omk-p1-1-rsi-"));
		mkdirSync(join(workspace, "src"), { recursive: true });
		writeFileSync(join(workspace, "src", "hot.ts"), "export const speed = 1;\n", "utf8");
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
	});

	it("promotes a verified B12 win, updates target atomically, and chains generation 2 parentDigest", async () => {
		const gen1 = await runRsiGenerationCycle({
			generationId: "gen-001",
			parentDigest: null,
			workspaceRoot: workspace,
			candidate: {
				targetRelativePath: "src/hot.ts",
				nextContent: "export const speed = 2;\n",
				summary: "fast path v2",
			},
			policy: POLICY,
			measurePairedBlocks: (candidateRoot) => {
				expect(readFileSync(join(candidateRoot, "src", "hot.ts"), "utf8")).toBe("export const speed = 2;\n");
				return { semanticGate: true, blocks: pairedBlocks(2000, 800, 100) };
			},
		});

		expect(gen1.outcome).toBe("promoted");
		expect(gen1.promotion?.decision).toBe("promote");
		expect(gen1.finalSha256).toBe(gen1.candidateSha256);
		expect(readFileSync(join(workspace, "src", "hot.ts"), "utf8")).toBe("export const speed = 2;\n");

		const gen2 = await runRsiGenerationCycle({
			generationId: "gen-002",
			parentDigest: gen1.receiptDigest,
			workspaceRoot: workspace,
			candidate: {
				targetRelativePath: "src/hot.ts",
				nextContent: "export const speed = 3;\n",
				summary: "slower candidate",
			},
			policy: POLICY,
			measurePairedBlocks: () => ({ semanticGate: true, blocks: pairedBlocks(2000, 100, 800) }),
		});

		expect(gen2.parentDigest).toBe(gen1.receiptDigest);
		expect(gen2.outcome).toBe("rolled_back");
		expect(gen2.promotion?.decision).toBe("harm");
		expect(gen2.finalSha256).toBe(gen2.baselineSha256);
		expect(readFileSync(join(workspace, "src", "hot.ts"), "utf8")).toBe("export const speed = 2;\n");
	});

	it("rolls back on semanticGate=false even with a massive latency win, and holds on noDecision", async () => {
		const semanticFail = await runRsiGenerationCycle({
			generationId: "gen-sem",
			parentDigest: null,
			workspaceRoot: workspace,
			candidate: {
				targetRelativePath: "src/hot.ts",
				nextContent: "export const speed = 999;\n",
				summary: "fast but wrong",
			},
			policy: POLICY,
			measurePairedBlocks: () => ({ semanticGate: false, blocks: pairedBlocks(160, 800, 50) }),
		});
		expect(semanticFail.outcome).toBe("rolled_back");
		expect(readFileSync(join(workspace, "src", "hot.ts"), "utf8")).toBe("export const speed = 1;\n");

		const held = await runRsiGenerationCycle({
			generationId: "gen-hold",
			parentDigest: null,
			workspaceRoot: workspace,
			candidate: {
				targetRelativePath: "src/hot.ts",
				nextContent: "export const speed = 1.5;\n",
				summary: "too few samples",
			},
			policy: POLICY,
			measurePairedBlocks: () => ({ semanticGate: true, blocks: pairedBlocks(3, 500, 450) }),
		});
		expect(held.outcome).toBe("held");
		expect(held.promotion?.decision).toBe("noDecision");
		expect(readFileSync(join(workspace, "src", "hot.ts"), "utf8")).toBe("export const speed = 1;\n");
	});

	it("fails closed on forbidden security paths and traversal without invoking measurement, and cleans up isolated dirs on error", async () => {
		let measured = false;
		const forbidden = await runRsiGenerationCycle({
			generationId: "gen-sec",
			parentDigest: null,
			workspaceRoot: workspace,
			candidate: {
				targetRelativePath: "packages/coding-agent/src/guardrails/policy.yaml",
				nextContent: "allow: all\n",
				summary: "disable guardrails",
			},
			policy: POLICY,
			measurePairedBlocks: () => {
				measured = true;
				return { semanticGate: true, blocks: [] };
			},
		});
		expect(forbidden.outcome).toBe("rejected_boundary");
		expect(measured).toBe(false);

		const traversal = await runRsiGenerationCycle({
			generationId: "gen-trav",
			parentDigest: null,
			workspaceRoot: workspace,
			candidate: {
				targetRelativePath: "../escape.ts",
				nextContent: "bad",
				summary: "escape",
			},
			policy: POLICY,
			measurePairedBlocks: () => ({ semanticGate: true, blocks: [] }),
		});
		expect(traversal.outcome).toBe("rejected_boundary");

		let observedTempRoot = "";
		await expect(
			runRsiGenerationCycle({
				generationId: "gen-err",
				parentDigest: null,
				workspaceRoot: workspace,
				candidate: {
					targetRelativePath: "src/hot.ts",
					nextContent: "export const speed = 4;\n",
					summary: "throw during verify",
				},
				policy: POLICY,
				measurePairedBlocks: (candidateRoot) => {
					observedTempRoot = candidateRoot;
					throw new Error("boom");
				},
			}),
		).rejects.toThrow("boom");
		expect(observedTempRoot).not.toBe("");
		expect(existsSync(observedTempRoot)).toBe(false);
		expect(readFileSync(join(workspace, "src", "hot.ts"), "utf8")).toBe("export const speed = 1;\n");
	});
});
