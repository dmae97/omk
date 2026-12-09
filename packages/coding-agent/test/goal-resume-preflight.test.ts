import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeDurableGoalGeneration, createDurableGoal } from "../src/core/durable-goal.ts";
import { createDurableGoalCheckpoint } from "../src/core/durable-goal-checkpoint.ts";
import { DurableGoalStore } from "../src/core/durable-goal-store.ts";
import goalController, { type GoalControllerOptions } from "../src/core/extensions/builtin/goal-controller.ts";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "../src/core/extensions/types.ts";
import {
	assertGoalResumePreflight,
	evaluateGoalResumePreflight,
	formatResumePreflightReport,
	goalResumePreflightEnabled,
} from "../src/core/goal-resume-preflight.ts";
import type { GoalWorkspaceState } from "../src/core/goal-verification.ts";
import { goalStateDirectory } from "../src/core/goal-verification.ts";
import { getTrackedDetachedChildCount, trackDetachedChildPid, untrackDetachedChildPid } from "../src/utils/shell.ts";

const NOW = "2026-11-29T00:00:00.000Z";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const COMPLETE_A: GoalWorkspaceState = { sha256: SHA_A, completeness: "complete" };

function baseGoal() {
	return createDurableGoal({ id: "g-h3", objective: "finish H3 preflight", maxRounds: 3, now: NOW });
}

describe("goalResumePreflightEnabled", () => {
	it("is opt-in and defaults off when unset or disabled", () => {
		expect(goalResumePreflightEnabled({})).toBe(false);
		expect(goalResumePreflightEnabled({ OMK_GOAL_RESUME_PREFLIGHT: "0" })).toBe(false);
		expect(goalResumePreflightEnabled({ OMK_GOAL_RESUME_PREFLIGHT: "false" })).toBe(false);
		expect(goalResumePreflightEnabled({ OMK_GOAL_RESUME_PREFLIGHT: "1" })).toBe(true);
	});
});

describe("evaluateGoalResumePreflight", () => {
	it("passes a clean positive control without restoring approvals or re-executing effects", () => {
		const goal = baseGoal();
		const generation = computeDurableGoalGeneration(goal);
		const report = evaluateGoalResumePreflight({
			goal,
			observed: {
				workspace: COMPLETE_A,
				availableTools: ["bash", "read", "mcp__check"],
				activeModelId: "claude-opus-5-5",
				activeChildCount: 0,
				unknownSideEffectIds: [],
			},
			prior: {
				workspaceSha256: SHA_A,
				requiredTools: ["mcp__check"],
				expectedModelId: "claude-opus-5-5",
				hadApprovedSmokeCommand: true,
				receiptIds: [{ id: "r-1", digest: "d-1", goalGeneration: generation }],
			},
			currentApprovedCommand: "npm test",
			receiptMatches: (id, digest) => id === "r-1" && digest === "d-1",
		});

		expect(report.verdict).toBe("ready");
		expect(report.findings).toEqual([]);
		expect(report.reexecuteEffects).toBe(false);
		expect(report.approvalRestored).toBe(false);
		expect(formatResumePreflightReport(report)).toContain("verdict: ready");
	});

	it("blocks on workspace drift and incomplete workspace scope", () => {
		const goal = baseGoal();
		const drifted = evaluateGoalResumePreflight({
			goal,
			observed: { workspace: { sha256: SHA_B, completeness: "complete" } },
			prior: { workspaceSha256: SHA_A },
		});
		expect(drifted.verdict).toBe("blocked");
		expect(drifted.findings.map((f) => f.code)).toContain("workspace-drifted");

		const incomplete = evaluateGoalResumePreflight({
			goal,
			observed: { workspace: { sha256: SHA_A, completeness: "partial_truncated" } },
			prior: { workspaceSha256: SHA_A },
		});
		expect(incomplete.verdict).toBe("blocked");
		expect(incomplete.findings.map((f) => f.code)).toContain("workspace-incomplete");
	});

	it("blocks when required tools disappear or tool inventory is unobserved", () => {
		const goal = baseGoal();
		const missing = evaluateGoalResumePreflight({
			goal,
			observed: { workspace: COMPLETE_A, availableTools: ["read"] },
			prior: { requiredTools: ["read", "github__list_issues"] },
		});
		expect(missing.verdict).toBe("blocked");
		expect(missing.findings).toContainEqual(expect.objectContaining({ code: "missing-tools", severity: "blocker" }));

		const unobserved = evaluateGoalResumePreflight({
			goal,
			observed: { workspace: COMPLETE_A },
			prior: { requiredTools: ["github__list_issues"] },
		});
		expect(unobserved.verdict).toBe("blocked");
		expect(unobserved.findings.map((f) => f.code)).toContain("missing-tools");
	});

	it("never restores smoke-command approval on restart and blocks revoked approvals", () => {
		const goal = baseGoal();
		const afterRestart = evaluateGoalResumePreflight({
			goal,
			observed: { workspace: COMPLETE_A },
			prior: { hadApprovedSmokeCommand: true },
			currentApprovedCommand: undefined,
		});
		expect(afterRestart.verdict).toBe("blocked");
		expect(afterRestart.approvalRestored).toBe(false);
		expect(afterRestart.findings).toContainEqual(
			expect.objectContaining({ code: "approval-not-restored", severity: "blocker" }),
		);

		const revoked = evaluateGoalResumePreflight({
			goal,
			observed: { workspace: COMPLETE_A },
			prior: { approvalRevoked: true },
			currentApprovedCommand: "npm test",
		});
		expect(revoked.verdict).toBe("blocked");
		expect(revoked.findings).toContainEqual(
			expect.objectContaining({ code: "approval-revoked", severity: "blocker" }),
		);
	});

	it("blocks on stale receipts, unknown side effects, and lingering child processes", () => {
		const goal = baseGoal();
		const generation = computeDurableGoalGeneration(goal);
		const report = evaluateGoalResumePreflight({
			goal,
			observed: {
				workspace: COMPLETE_A,
				activeChildCount: 2,
				unknownSideEffectIds: ["write-001"],
			},
			prior: {
				receiptIds: [
					{ id: "r-old", digest: "d-old", goalGeneration: "0".repeat(64) },
					{ id: "r-bad", digest: "d-bad", goalGeneration: generation },
				],
			},
			receiptMatches: () => false,
		});
		expect(report.verdict).toBe("blocked");
		const codes = report.findings.map((f) => f.code);
		expect(codes).toContain("stale-receipt");
		expect(codes).toContain("unknown-side-effect");
		expect(codes).toContain("lingering-child-process");
		const formatted = formatResumePreflightReport(report);
		expect(formatted).toContain("Observed:");
		expect(formatted).toContain("Findings:");
	});

	it("surfaces model switch and historical checkpoints as advisories without silently hiding them", () => {
		const created = baseGoal();
		const checkpoint = createDurableGoalCheckpoint(
			created,
			{ core: ["step 1"], verifiedEvidenceIds: [], open: ["step 2"], next: "verify", capturedAt: NOW },
			NOW,
		);
		const staleGenerationGoal = {
			...created,
			completedRounds: 1,
			checkpoint,
		};
		const report = evaluateGoalResumePreflight({
			goal: staleGenerationGoal,
			observed: { workspace: COMPLETE_A, activeModelId: "gpt-6-astra" },
			prior: { expectedModelId: "claude-opus-5-5" },
		});
		expect(report.verdict).toBe("ready");
		expect(report.findings).toEqual([
			expect.objectContaining({ code: "historical-checkpoint", severity: "advisory" }),
			expect.objectContaining({ code: "model-changed", severity: "advisory" }),
		]);
	});
});

describe("assertGoalResumePreflight", () => {
	it("is inert when OMK_GOAL_RESUME_PREFLIGHT is off and throws DurableGoalError when blocked with flag on", () => {
		const goal = baseGoal();
		expect(
			assertGoalResumePreflight(
				{
					goal,
					cwd: "/tmp",
					captureWorkspace: () => ({ sha256: SHA_A, completeness: "unavailable" }),
				},
				{},
			),
		).toBeUndefined();

		expect(() =>
			assertGoalResumePreflight(
				{
					goal,
					cwd: "/tmp",
					captureWorkspace: () => ({ sha256: SHA_A, completeness: "unavailable" }),
				},
				{ OMK_GOAL_RESUME_PREFLIGHT: "1" },
			),
		).toThrow(/workspace-incomplete/);

		const ready = assertGoalResumePreflight(
			{
				goal,
				cwd: "/tmp",
				captureWorkspace: () => COMPLETE_A,
				prior: { workspaceSha256: SHA_A },
			},
			{ OMK_GOAL_RESUME_PREFLIGHT: "1" },
		);
		expect(ready?.verdict).toBe("ready");
	});
});

describe("goalController /goal pause -> /goal resume preflight integration", () => {
	const roots: string[] = [];
	afterEach(async () => {
		vi.unstubAllEnvs();
		await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
	});

	async function gitRepo(): Promise<string> {
		const cwd = await mkdtemp(join(tmpdir(), "omk-h3-resume-"));
		roots.push(cwd);
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "Test"], { cwd });
		await writeFile(join(cwd, "README.md"), "v1\n");
		execFileSync("git", ["add", "README.md"], { cwd });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
		return cwd;
	}

	function setupController(options?: GoalControllerOptions) {
		const commands = new Map<string, RegisteredCommand>();
		const omk = {
			registerCommand: (name: string, cmd: RegisteredCommand) => commands.set(name, cmd),
			on: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			getActiveTools: () => ["read", "bash"],
		} as unknown as ExtensionAPI;
		goalController(omk, options);
		const command = commands.get("goal");
		if (!command) throw new Error("goal command missing");
		return command;
	}

	it("blocks /goal resume on workspace drift after /goal pause and surfaces model switch when restored", async () => {
		vi.stubEnv("OMK_GOAL_AUTONOMY", "0");
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
		const cwd = await gitRepo();
		const goalCommand = setupController();
		const notifications: Array<{ message: string; level: string }> = [];
		const ctx = {
			cwd,
			model: { id: "claude-opus-5-5" },
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getEntries: () => [] },
			ui: { notify: (message: string, level = "info") => notifications.push({ message, level }) },
		} as unknown as ExtensionCommandContext;

		await goalCommand.handler("ship H3 pause snapshot", ctx);
		await goalCommand.handler("pause", ctx);
		await writeFile(join(cwd, "README.md"), "mutated while paused\n");

		notifications.length = 0;
		await goalCommand.handler("resume", ctx);
		expect(notifications.at(-1)?.level).toBe("error");
		expect(notifications.at(-1)?.message).toContain("workspace-drifted");
		const store = new DurableGoalStore(join(goalStateDirectory(cwd), "current.json"));
		expect((await store.current())?.status).toBe("paused");

		await writeFile(join(cwd, "README.md"), "v1\n");
		(ctx as unknown as { model: { id: string } }).model = { id: "gpt-6-astra" };
		notifications.length = 0;
		await goalCommand.handler("resume", ctx);
		expect(notifications.at(-1)?.level).toBe("info");
		expect(notifications.at(-1)?.message).toContain("model-changed");
		expect((await store.current())?.status).toBe("active");
	});

	it("keeps /goal resume unchanged when OMK_GOAL_RESUME_PREFLIGHT is off", async () => {
		vi.stubEnv("OMK_GOAL_AUTONOMY", "0");
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "0");
		const cwd = await gitRepo();
		const goalCommand = setupController();
		const notifications: Array<{ message: string; level: string }> = [];
		const ctx = {
			cwd,
			model: { id: "claude-opus-5-5" },
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getEntries: () => [] },
			ui: { notify: (message: string, level = "info") => notifications.push({ message, level }) },
		} as unknown as ExtensionCommandContext;

		await goalCommand.handler("ship default path", ctx);
		await goalCommand.handler("pause", ctx);
		await writeFile(join(cwd, "README.md"), "mutated while paused\n");
		await goalCommand.handler("resume", ctx);
		const store = new DurableGoalStore(join(goalStateDirectory(cwd), "current.json"));
		expect((await store.current())?.status).toBe("active");
	});

	it("hard-blocks /goal resume and /goal resume --ack via getActiveChildCount seam while children linger", async () => {
		vi.stubEnv("OMK_GOAL_AUTONOMY", "0");
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
		const cwd = await gitRepo();
		let activeChildren = 2;
		const goalCommand = setupController({ getActiveChildCount: () => activeChildren });
		const notifications: Array<{ message: string; level: string }> = [];
		const ctx = {
			cwd,
			model: { id: "claude-opus-5-5" },
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getEntries: () => [] },
			ui: { notify: (message: string, level = "info") => notifications.push({ message, level }) },
		} as unknown as ExtensionCommandContext;

		await goalCommand.handler("guard lingering children", ctx);
		await goalCommand.handler("pause", ctx);
		const store = new DurableGoalStore(join(goalStateDirectory(cwd), "current.json"));

		for (const cmd of ["resume", "resume --ack"]) {
			notifications.length = 0;
			await goalCommand.handler(cmd, ctx);
			expect(notifications.at(-1)?.level).toBe("error");
			expect(notifications.at(-1)?.message).toContain("lingering-child-process");
			expect((await store.current())?.status).toBe("paused");
		}

		activeChildren = 0;
		notifications.length = 0;
		await goalCommand.handler("resume", ctx);
		expect(notifications.at(-1)?.level).toBe("info");
		expect((await store.current())?.status).toBe("active");
	});

	it("tracks live detached child PIDs by default and stays inert when OMK_GOAL_RESUME_PREFLIGHT is off", async () => {
		vi.stubEnv("OMK_GOAL_AUTONOMY", "0");
		const cwd = await gitRepo();
		const fakePid = 999_991;
		const baselineCount = getTrackedDetachedChildCount();
		trackDetachedChildPid(fakePid);
		try {
			expect(getTrackedDetachedChildCount()).toBe(baselineCount + 1);
			const notifications: Array<{ message: string; level: string }> = [];
			const ctx = {
				cwd,
				model: { id: "claude-opus-5-5" },
				isIdle: () => true,
				hasPendingMessages: () => false,
				sessionManager: { getEntries: () => [] },
				ui: { notify: (message: string, level = "info") => notifications.push({ message, level }) },
			} as unknown as ExtensionCommandContext;

			vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
			const goalCommand = setupController();
			await goalCommand.handler("guard detached pid", ctx);
			await goalCommand.handler("pause", ctx);
			const store = new DurableGoalStore(join(goalStateDirectory(cwd), "current.json"));

			for (const cmd of ["resume", "resume --ack"]) {
				notifications.length = 0;
				await goalCommand.handler(cmd, ctx);
				expect(notifications.at(-1)?.level).toBe("error");
				expect(notifications.at(-1)?.message).toContain("lingering-child-process");
				expect((await store.current())?.status).toBe("paused");
			}

			// Flag off keeps G0 resume behavior even with a tracked detached child.
			vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "0");
			await goalCommand.handler("resume", ctx);
			expect((await store.current())?.status).toBe("active");

			// Re-enable flag, pause again, untrack child, and verify clean resume.
			vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
			await goalCommand.handler("pause", ctx);
			untrackDetachedChildPid(fakePid);
			expect(getTrackedDetachedChildCount()).toBe(baselineCount);
			await goalCommand.handler("resume", ctx);
			expect((await store.current())?.status).toBe("active");
		} finally {
			untrackDetachedChildPid(fakePid);
		}
	});

	it("allows /goal resume --ack for workspace drift while preserving unified session snapshots", async () => {
		vi.stubEnv("OMK_GOAL_AUTONOMY", "0");
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
		const cwd = await gitRepo();
		const goalCommand = setupController({ getActiveChildCount: () => 0 });
		const notifications: Array<{ message: string; level: string }> = [];
		const ctx = {
			cwd,
			model: { id: "claude-opus-5-5" },
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getEntries: () => [] },
			ui: { notify: (message: string, level = "info") => notifications.push({ message, level }) },
		} as unknown as ExtensionCommandContext;

		await goalCommand.handler("ack drift", ctx);
		await goalCommand.handler("pause", ctx);
		await writeFile(join(cwd, "README.md"), "drifted\n");

		await goalCommand.handler("resume", ctx);
		expect(notifications.at(-1)?.level).toBe("error");
		expect(notifications.at(-1)?.message).toContain("workspace-drifted");

		await goalCommand.handler("resume --ack", ctx);
		expect(notifications.at(-1)?.level).toBe("info");
		expect(notifications.at(-1)?.message).toContain("[advisory] workspace-drifted");
		const store = new DurableGoalStore(join(goalStateDirectory(cwd), "current.json"));
		expect((await store.current())?.status).toBe("active");
	});
});
