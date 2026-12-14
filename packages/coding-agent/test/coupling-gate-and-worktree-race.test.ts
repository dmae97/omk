import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RESOURCE_ADMISSION_VERSION } from "../src/core/resource-admission.ts";
import { applyCouplingGateToPlan } from "../src/core/subagent-coupling-gate.ts";
import { launchSubagentLanes } from "../src/core/subagent-lane-launcher.ts";
import { buildSubagentOrchestrationPlan } from "../src/core/subagent-orchestration.ts";
import { estimateTextTokens } from "../src/core/tool-morphing/cross-provider-handoff.ts";
import { WorkloadPermitPool } from "../src/core/workload-permit-pool.ts";
import {
	boundReadonlyExploreSummary,
	reclaimProcessGroup,
	runBestOf2WorktreeRace,
	selectRaceWinner,
} from "../src/core/worktree-race.ts";

describe("Coupling-Density gate and Best-of-2 Worktree Racing", () => {
	const dirs: string[] = [];
	const makeDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "omk-race-test-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		delete process.env.OMK_COUPLING_GATE;
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("downgrades high-coupling parallel write lanes to sequential execution inside launchSubagentLanes", async () => {
		const dir = makeDir();
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/shared.ts"), "export const V = 1;\n");
		writeFileSync(join(dir, "src/a.ts"), 'import { V } from "./shared.ts";\nexport const a = V;\n');
		writeFileSync(join(dir, "src/b.ts"), 'import { V } from "./shared.ts";\nexport const b = V;\n');

		const plan = buildSubagentOrchestrationPlan({
			runId: "run-coupling",
			inventory: {
				tools: [
					{ name: "read", kind: "tool" },
					{ name: "edit", kind: "tool" },
					{ name: "write", kind: "tool" },
					{ name: "bash", kind: "tool" },
				],
				skills: [],
				mcp: [],
				hooks: [],
			},
			lanes: [
				{ id: "lane-a", role: "executor", task: "edit a", writeScope: ["src/a.ts"] },
				{ id: "lane-b", role: "executor", task: "edit b", writeScope: ["src/b.ts"] },
			],
		});
		// Simulate a parallel writer batch (e.g. disjoint files scheduled concurrently) before the coupling gate runs.
		const parallelWriterPlan = {
			...plan,
			batches: [{ index: 0, laneIds: ["lane-a", "lane-b"], reason: "ready-parallel" as const }],
			route: { ...plan.route, width: 2, topology: "parallel" as const },
		};

		const gated = applyCouplingGateToPlan(dir, parallelWriterPlan);
		expect(gated.decision.allowedParallelWrite).toBe(false);
		expect(gated.decision.couplingDensity).toBeGreaterThanOrEqual(0.25);
		expect(gated.downgraded).toBe(true);
		expect(gated.plan.route.width).toBe(1);
		expect(gated.plan.route.topology).toBe("serial");

		process.env.OMK_COUPLING_GATE = "1";
		const launched = await launchSubagentLanes({
			plan: parallelWriterPlan,
			promptRunId: "p-1",
			couplingGateCwd: dir,
			decision: {
				schemaVersion: RESOURCE_ADMISSION_VERSION,
				decisionId: "dec-1",
				snapshotDigest: "0".repeat(64),
				pressure: "normal",
				action: "allow",
				maxParallelLanes: 4,
				maxHeavyProcesses: 2,
				maxToolConcurrency: 4,
				reasons: [],
				decidedAt: "2026-12-14T00:00:00.000Z",
			},
			permitPool: new WorkloadPermitPool({ capacity: 4 }),
			launchLane: async () => {
				await new Promise((r) => setTimeout(r, 15));
			},
		});

		expect(launched.effectiveLaneWidth).toBe(1);
		expect(launched.maxObservedConcurrency).toBe(1);
		expect(launched.allLanesCompleted).toBe(true);
	});

	it("gates Best-of-2 worktree racing to VerifyStall >= 3, picks smaller passing diff, and reclaims losing PGID", async () => {
		const repo = makeDir();
		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync("git", ["config", "user.email", "race@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Race"], { cwd: repo });
		writeFileSync(join(repo, "target.ts"), "export const answer = 0;\n");
		execFileSync("git", ["add", "."], { cwd: repo });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

		const skipped = await runBestOf2WorktreeRace({
			repoCwd: repo,
			verifyStallCount: 2,
			families: ["codex", "claude-glm-kimi"],
			runLane: async () => ({ passed: true }),
		});
		expect(skipped.triggered).toBe(false);

		let loserPid = 0;
		const raced = await runBestOf2WorktreeRace({
			repoCwd: repo,
			verifyStallCount: 3,
			families: ["codex", "claude-glm-kimi"],
			runLane: async (ctx) => {
				if (ctx.family === "codex") {
					writeFileSync(join(ctx.worktreePath, "target.ts"), "export const answer = 42;\n");
					return { passed: true };
				}
				const sleeper = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
				loserPid = sleeper.pid ?? 0;
				if (loserPid > 0) ctx.registerProcessGroup(loserPid);
				await new Promise<void>((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve(), { once: true });
					sleeper.once("exit", () => resolve());
				});
				return { passed: false, error: "aborted" };
			},
		});

		expect(raced.triggered).toBe(true);
		expect(raced.winner?.family).toBe("codex");
		expect(raced.winner?.diffLines).toBe(2);
		expect(raced.winner?.patchDiff).toContain("answer = 42");
		expect(loserPid).toBeGreaterThan(0);
		expect(raced.reclaimedLoserPids).toContain(loserPid);

		// Confirm losing process group is genuinely gone.
		const postState = await reclaimProcessGroup(loserPid, 50);
		expect(postState).toBe("already_gone");
	});

	it("prefers fewer diff lines when both race lanes pass and bounds read-only exploration to <=300 tokens", () => {
		const winner = selectRaceWinner([
			{ laneId: "a", family: "codex", passed: true, diffLines: 24, durationMs: 100, patchDiff: "a" },
			{ laneId: "b", family: "claude-glm-kimi", passed: true, diffLines: 6, durationMs: 120, patchDiff: "b" },
		]);
		expect(winner?.laneId).toBe("b");

		const longSummary = "finding ".repeat(400);
		const bounded = boundReadonlyExploreSummary(longSummary);
		expect(estimateTextTokens(bounded)).toBeLessThanOrEqual(300);
	});

	it("mirrors dirty uncommitted edits into race worktrees and counts newly created untracked files in diffLines", async () => {
		const repo = makeDir();
		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync("git", ["config", "user.email", "race@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Race"], { cwd: repo });
		writeFileSync(join(repo, "base.ts"), "export const step = 1;\n");
		execFileSync("git", ["add", "."], { cwd: repo });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

		// Uncommitted tracked edit + untracked file in parent workspace before race begins.
		writeFileSync(join(repo, "base.ts"), "export const step = 2;\n");
		writeFileSync(join(repo, "scratch-helper.ts"), "export const h = true;\n");

		let sawDirty = false;
		const raced = await runBestOf2WorktreeRace({
			repoCwd: repo,
			verifyStallCount: 3,
			families: ["codex", "claude-glm-kimi"],
			runLane: async (ctx) => {
				const baseContent = execFileSync("cat", [join(ctx.worktreePath, "base.ts")], { encoding: "utf8" });
				if (baseContent.includes("step = 2")) sawDirty = true;
				if (ctx.family === "codex") {
					writeFileSync(join(ctx.worktreePath, "new-fix.ts"), "export const fix = 1;\nexport const ok = true;\n");
					return { passed: true };
				}
				return { passed: false, error: "not selected" };
			},
		});

		expect(sawDirty).toBe(true);
		expect(raced.winner?.family).toBe("codex");
		expect(raced.winner?.diffLines).toBeGreaterThanOrEqual(2);
	});
});
