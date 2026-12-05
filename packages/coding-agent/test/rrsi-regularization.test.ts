import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PairedBlock, PromotionPolicy } from "../src/core/performance-upgrade/promotion-gate.ts";
import {
	computeAnnealedEditBudget,
	computeStructuralNovelty,
	detectEvolutionStall,
	evaluateRrsiSelection,
	findFalsifiedHypothesis,
	identifyPrunableComponents,
	type RsiEvolutionHistoryEntry,
	screenRsiCandidateLeakage,
} from "../src/core/performance-upgrade/rrsi-regularization.ts";
import { runRsiGenerationCycle } from "../src/core/performance-upgrade/rsi-generation-cycle.ts";

const STRONG_PROMOTE_BLOCKS: readonly PairedBlock[] = Array.from({ length: 2000 }, (_, idx) => ({
	blockId: `blk-${idx + 1}`,
	order: idx % 2 === 0 ? "01" : "10",
	baseline: { latencyMs: 800, success: true, falseCompletion: false },
	candidate: { latencyMs: 100, success: true, falseCompletion: false },
}));

const POLICY: PromotionPolicy = {
	capMs: 1_000,
	minLatencyGainMs: 50,
	successMargin: 0.2,
	falseCompletionMargin: 0.2,
};

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
	const dir = mkdtempSync(join(tmpdir(), "omk-rrsi-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("RRSI regularization primitives (arXiv:2609.24972v3)", () => {
	it("anneals edit budget monotonically from b_max to b_min via cosine schedule (Eq. 4)", () => {
		expect(computeAnnealedEditBudget(0, 20, { minEdits: 1, maxEdits: 4 })).toBe(4);
		expect(computeAnnealedEditBudget(10, 20, { minEdits: 1, maxEdits: 4 })).toBe(3);
		expect(computeAnnealedEditBudget(18, 20, { minEdits: 1, maxEdits: 4 })).toBe(2);
		expect(computeAnnealedEditBudget(20, 20, { minEdits: 1, maxEdits: 4 })).toBe(1);

		let prev = Number.POSITIVE_INFINITY;
		for (let round = 0; round <= 20; round++) {
			const budget = computeAnnealedEditBudget(round, 20, { minEdits: 1, maxEdits: 4 });
			expect(budget).toBeLessThanOrEqual(prev);
			expect(budget).toBeGreaterThanOrEqual(1);
			prev = budget;
		}
		expect(() => computeAnnealedEditBudget(1, 0, { minEdits: 1, maxEdits: 4 })).toThrow();
		expect(() => computeAnnealedEditBudget(1, 10, { minEdits: 5, maxEdits: 3 })).toThrow();
	});

	it("tracks falsified hypotheses, stall windows, and unseen structural novelty (Eq. 15-16)", () => {
		const history: readonly RsiEvolutionHistoryEntry[] = [
			{
				generationId: "gen-1",
				hypothesisKey: "prompt:verbose-retries",
				components: ["prompt"],
				accepted: false,
				deltaScore: 0.005,
				deltaCostRatio: 0.25,
			},
			{
				generationId: "gen-2",
				hypothesisKey: "skill:repo-map",
				components: ["skill"],
				accepted: true,
				deltaScore: 0.01,
				deltaCostRatio: -0.05,
			},
			{
				generationId: "gen-3",
				hypothesisKey: "prompt:reword",
				components: ["prompt"],
				accepted: false,
				deltaScore: 0.004,
				deltaCostRatio: 0.02,
			},
		];

		expect(findFalsifiedHypothesis("prompt:verbose-retries", history)?.generationId).toBe("gen-1");
		expect(findFalsifiedHypothesis("skill:repo-map", history)).toBeNull();
		expect(detectEvolutionStall(history, 3, 0.017)).toBe(true);
		expect(detectEvolutionStall(history, 4, 0.017)).toBe(false);
		expect(detectEvolutionStall(history, 3, 0.008)).toBe(false);

		expect(computeStructuralNovelty(["prompt", "control_flow"], history)).toBe(0);
		expect(computeStructuralNovelty(["skill"], history)).toBe(0);
		expect(computeStructuralNovelty(["memory", "client_tool", "skill"], history)).toBe(2);
	});

	it("screens benchmark leakage tokens and inert no-op diffs before evaluation", () => {
		const baseline = "export const retryLimit = 2;\n";
		const leaking = 'export const retryLimit = taskName === "tb2_docker_fix_04" ? 9 : 2;\n';
		const leakVerdict = screenRsiCandidateLeakage(leaking, {
			baselineText: baseline,
			forbiddenBenchmarkTokens: ["tb2_docker_fix_04", "harvey_case_19"],
		});
		expect(leakVerdict.passed).toBe(false);
		expect(leakVerdict.kind).toBe("benchmark_leakage");
		expect(leakVerdict.matchedTokens).toEqual(["tb2_docker_fix_04"]);

		const inertVerdict = screenRsiCandidateLeakage("export const retryLimit = 2;  // comment only\n", {
			baselineText: baseline,
			forbiddenBenchmarkTokens: ["tb2_docker_fix_04"],
		});
		expect(inertVerdict.passed).toBe(false);
		expect(inertVerdict.kind).toBe("inert_change");

		const cleanVerdict = screenRsiCandidateLeakage("export const retryLimit = 3;\n", {
			baselineText: baseline,
			forbiddenBenchmarkTokens: ["tb2_docker_fix_04"],
		});
		expect(cleanVerdict.passed).toBe(true);
		expect(cleanVerdict.kind).toBe("clean");
	});

	it("enforces stability floor (Eq. 5), L2 cost budget (Eq. 7), and coding within-band rule (Eq. 17)", () => {
		const codingGate = {
			noiseDelta: 0.017,
			beta0: 0.1,
			beta1: 44.5, // ~25% extra tokens per +1/178 pass (Appendix E.1)
			withinBandWeights: { score: 0, cost: 1, novelty: 0.05 },
		};

		const floorFail = evaluateRrsiSelection({
			incumbentScore: 0.75,
			candidateScore: 0.73,
			bestObservedScore: 0.76,
			incumbentPolicyTokens: 1_000_000,
			candidatePolicyTokens: 900_000,
			structuralNovelty: 1,
			config: codingGate,
		});
		expect(floorFail.admissible).toBe(false);
		expect(floorFail.branch).toBe("rejected_stability_floor");

		// Appendix E.1 calibration: +7/178 passes (~0.0393) grants 10% + 175% = 185% cost budget -> 130% cost admitted
		const strongGainAdmitted = evaluateRrsiSelection({
			incumbentScore: 0.74,
			candidateScore: 0.74 + 7 / 178,
			bestObservedScore: 0.74,
			incumbentPolicyTokens: 1_000_000,
			candidatePolicyTokens: 2_300_000,
			structuralNovelty: 0,
			config: codingGate,
		});
		expect(strongGainAdmitted.admissible).toBe(true);
		expect(strongGainAdmitted.branch).toBe("above_noise_admitted");

		// Modest gain above delta (+4/178 ≈ 0.0225) grants ~110% budget -> 130% cost refused
		const bloatRefused = evaluateRrsiSelection({
			incumbentScore: 0.74,
			candidateScore: 0.74 + 4 / 178,
			bestObservedScore: 0.74,
			incumbentPolicyTokens: 1_000_000,
			candidatePolicyTokens: 2_300_000,
			structuralNovelty: 0,
			config: codingGate,
		});
		expect(bloatRefused.admissible).toBe(false);
		expect(bloatRefused.branch).toBe("rejected_cost_budget");

		// Coding w_s = 0: within-band score noise (+0.01 <= 0.017) with flat cost & no novelty is refused
		const noiseOnlyRefused = evaluateRrsiSelection({
			incumbentScore: 0.74,
			candidateScore: 0.75,
			bestObservedScore: 0.74,
			incumbentPolicyTokens: 1_000_000,
			candidatePolicyTokens: 1_000_000,
			structuralNovelty: 0,
			config: codingGate,
		});
		expect(noiseOnlyRefused.admissible).toBe(false);
		expect(noiseOnlyRefused.branch).toBe("rejected_within_noise_band");

		// Within-band cost reduction (-10% tokens) passes via -w_c * deltaC > 0
		const leanerAdmitted = evaluateRrsiSelection({
			incumbentScore: 0.74,
			candidateScore: 0.745,
			bestObservedScore: 0.74,
			incumbentPolicyTokens: 1_000_000,
			candidatePolicyTokens: 900_000,
			structuralNovelty: 0,
			config: codingGate,
		});
		expect(leanerAdmitted.admissible).toBe(true);
		expect(leanerAdmitted.branch).toBe("within_band_admitted");

		// Within-band unseen structural mechanism (nu_t = 1) with flat cost passes via w_n * nu_t > 0
		const noveltyAdmitted = evaluateRrsiSelection({
			incumbentScore: 0.74,
			candidateScore: 0.74,
			bestObservedScore: 0.74,
			incumbentPolicyTokens: 1_000_000,
			candidatePolicyTokens: 1_000_000,
			structuralNovelty: 1,
			config: codingGate,
		});
		expect(noveltyAdmitted.admissible).toBe(true);
		expect(noveltyAdmitted.branch).toBe("within_band_admitted");
	});

	it("identifies L1 structural pruning targets only after n_prune rounds without positive gain", () => {
		const history: readonly RsiEvolutionHistoryEntry[] = [
			{
				generationId: "g1",
				hypothesisKey: "h1",
				components: ["memory"],
				accepted: true,
				deltaScore: 0.0,
				deltaCostRatio: 0.05,
			},
			{
				generationId: "g2",
				hypothesisKey: "h2",
				components: ["skill"],
				accepted: true,
				deltaScore: 0.03,
				deltaCostRatio: 0.02,
			},
			{
				generationId: "g3",
				hypothesisKey: "h3",
				components: ["memory"],
				accepted: true,
				deltaScore: -0.01,
				deltaCostRatio: 0.01,
			},
			{
				generationId: "g4",
				hypothesisKey: "h4",
				components: ["subagent"],
				accepted: true,
				deltaScore: 0.0,
				deltaCostRatio: 0.1,
			},
		];

		expect(identifyPrunableComponents(history.slice(0, 3), ["memory", "skill"], 4)).toEqual([]);

		const targets = identifyPrunableComponents(history, ["memory", "skill", "subagent", "client_tool"], 4);
		expect(targets.map((t) => t.component)).toEqual(["memory", "subagent"]);
		expect(targets[0]).toMatchObject({ component: "memory", roundsObserved: 2, bestDeltaScore: 0 });
	});
});

describe("runRsiGenerationCycle with opt-in RRSI regularization", () => {
	it("rejects benchmark leakage and edit-budget overflow before running measurement", async () => {
		const root = makeTempWorkspace();
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src/policy.ts"), "export const maxSteps = 10;\n", "utf8");

		let measureCalls = 0;
		const leakReceipt = await runRsiGenerationCycle({
			generationId: "gen-leak",
			parentDigest: null,
			workspaceRoot: root,
			candidate: {
				targetRelativePath: "src/policy.ts",
				nextContent: 'export const maxSteps = task === "swebench_django_1234" ? 40 : 10;\n',
				summary: "task-specific step override",
				hypothesisKey: "policy:task-override",
				components: ["control_flow"],
				editCount: 1,
			},
			policy: POLICY,
			regularization: {
				round: 18,
				totalRounds: 20,
				minEdits: 1,
				maxEdits: 4,
				forbiddenBenchmarkTokens: ["swebench_django_1234"],
				history: [],
				activeComponents: ["control_flow"],
			},
			measurePairedBlocks: () => {
				measureCalls += 1;
				return { semanticGate: true, blocks: STRONG_PROMOTE_BLOCKS };
			},
		});

		expect(measureCalls).toBe(0);
		expect(leakReceipt.outcome).toBe("rejected_regularization");
		expect(leakReceipt.regularization?.leakageScreen.kind).toBe("benchmark_leakage");
		expect(readFileSync(join(root, "src/policy.ts"), "utf8")).toBe("export const maxSteps = 10;\n");

		const budgetReceipt = await runRsiGenerationCycle({
			generationId: "gen-budget",
			parentDigest: leakReceipt.receiptDigest,
			workspaceRoot: root,
			candidate: {
				targetRelativePath: "src/policy.ts",
				nextContent: "export const maxSteps = 14;\n",
				summary: "bundled 3 edits at closing round",
				hypothesisKey: "policy:bundle-3",
				components: ["control_flow"],
				editCount: 3,
			},
			policy: POLICY,
			regularization: {
				round: 20,
				totalRounds: 20,
				minEdits: 1,
				maxEdits: 4,
				history: [],
				activeComponents: ["control_flow"],
			},
			measurePairedBlocks: () => {
				measureCalls += 1;
				return { semanticGate: true, blocks: STRONG_PROMOTE_BLOCKS };
			},
		});

		expect(measureCalls).toBe(0);
		expect(budgetReceipt.outcome).toBe("rejected_regularization");
		expect(budgetReceipt.regularization?.editBudget).toBe(1);
	});

	it("vetoes a B12-promoting but token-bloated candidate and promotes a lean regulated candidate", async () => {
		const root = makeTempWorkspace();
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src/policy.ts"), "export const mode = 'v0';\n", "utf8");

		const selectionConfig = {
			noiseDelta: 0.017,
			beta0: 0.1,
			beta1: 10,
			withinBandWeights: { score: 0, cost: 1, novelty: 0.05 },
		};

		const bloated = await runRsiGenerationCycle({
			generationId: "gen-bloat",
			parentDigest: null,
			workspaceRoot: root,
			candidate: {
				targetRelativePath: "src/policy.ts",
				nextContent: "export const mode = 'v1-bloated';\n",
				summary: "adds +0.03 score at +150% token cost",
				hypothesisKey: "policy:bloat",
				components: ["prompt"],
				editCount: 1,
			},
			policy: POLICY,
			regularization: {
				round: 5,
				totalRounds: 20,
				bestObservedScore: 0.74,
				selection: selectionConfig,
				history: [],
				activeComponents: ["prompt"],
			},
			measurePairedBlocks: () => ({
				semanticGate: true,
				blocks: STRONG_PROMOTE_BLOCKS,
				incumbentScore: 0.74,
				candidateScore: 0.77,
				incumbentPolicyTokens: 1_000_000,
				candidatePolicyTokens: 2_500_000,
			}),
		});

		expect(bloated.outcome).toBe("rolled_back");
		expect(bloated.promotion?.decision).toBe("promote");
		expect(bloated.regularization?.selection?.branch).toBe("rejected_cost_budget");
		expect(readFileSync(join(root, "src/policy.ts"), "utf8")).toBe("export const mode = 'v0';\n");

		const lean = await runRsiGenerationCycle({
			generationId: "gen-lean",
			parentDigest: bloated.receiptDigest,
			workspaceRoot: root,
			candidate: {
				targetRelativePath: "src/policy.ts",
				nextContent: "export const mode = 'v2-lean';\n",
				summary: "adds +0.05 score at +20% token cost",
				hypothesisKey: "policy:lean",
				components: ["memory"],
				editCount: 1,
			},
			policy: POLICY,
			regularization: {
				round: 6,
				totalRounds: 20,
				bestObservedScore: 0.74,
				selection: selectionConfig,
				history: [
					{
						generationId: "g1",
						hypothesisKey: "h1",
						components: ["subagent"],
						accepted: true,
						deltaScore: 0,
						deltaCostRatio: 0.04,
					},
					{
						generationId: "g2",
						hypothesisKey: "h2",
						components: ["subagent"],
						accepted: true,
						deltaScore: -0.01,
						deltaCostRatio: 0.02,
					},
					{
						generationId: "g3",
						hypothesisKey: "h3",
						components: ["prompt"],
						accepted: true,
						deltaScore: 0.02,
						deltaCostRatio: 0.01,
					},
					{
						generationId: "g4",
						hypothesisKey: "h4",
						components: ["subagent"],
						accepted: true,
						deltaScore: 0,
						deltaCostRatio: 0.03,
					},
				],
				activeComponents: ["subagent", "prompt", "memory"],
				pruneWindowRounds: 4,
			},
			measurePairedBlocks: () => ({
				semanticGate: true,
				blocks: STRONG_PROMOTE_BLOCKS,
				incumbentScore: 0.74,
				candidateScore: 0.79,
				incumbentPolicyTokens: 1_000_000,
				candidatePolicyTokens: 1_200_000,
			}),
		});

		expect(lean.outcome).toBe("promoted");
		expect(lean.regularization?.selection?.branch).toBe("above_noise_admitted");
		expect(lean.regularization?.structuralNovelty).toBe(1);
		expect(lean.regularization?.pruningTargets.map((t) => t.component)).toEqual(["subagent"]);
		expect(existsSync(join(root, "src/policy.ts"))).toBe(true);
		expect(readFileSync(join(root, "src/policy.ts"), "utf8")).toBe("export const mode = 'v2-lean';\n");
	});
});
