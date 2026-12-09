import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeDurableGoalGeneration, createDurableGoal } from "../src/core/durable-goal.ts";
import { GoalAcceptance } from "../src/core/goal-acceptance.ts";
import { runGoalLifecyclePreflight } from "../src/core/goal-resume-ack.ts";
import {
	collectUnresolvedUnknownSideEffects,
	GOAL_RESUME_PREFLIGHT_SNAPSHOT_ENTRY,
	GoalResumePreflightSession,
	recoverPersistedPreflightSnapshot,
} from "../src/core/goal-resume-preflight-session.ts";
import { goalKeyOf } from "../src/core/goal-verification.ts";
import { getTrackedDetachedChildCount, trackDetachedChildPid, untrackDetachedChildPid } from "../src/utils/shell.ts";

const NOW = "2026-12-07T00:00:00.000Z";

interface CustomEntry {
	type: "custom";
	customType: string;
	data: unknown;
}

describe("GoalResumePreflightSession persistence & runtime signals", () => {
	const roots: string[] = [];

	afterEach(async () => {
		vi.unstubAllEnvs();
		await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
	});

	async function gitRepo(): Promise<string> {
		const cwd = await mkdtemp(join(tmpdir(), "omk-h3-persist-"));
		roots.push(cwd);
		execFileSync("git", ["init", "-q"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		execFileSync("git", ["config", "user.name", "Test"], { cwd });
		await writeFile(join(cwd, "README.md"), "v1\n");
		execFileSync("git", ["add", "README.md"], { cwd });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
		return cwd;
	}

	it("persists pause snapshots across a fresh session instance (process restart) and blocks drift/unrestored approval", async () => {
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
		const cwd = await gitRepo();
		const goal = createDurableGoal({ id: "g-restart", objective: "survive restart", maxRounds: 3, now: NOW });
		const entries: CustomEntry[] = [];
		const omk = {
			getActiveTools: () => ["read", "bash"],
			appendEntry: (customType: string, data?: unknown) => entries.push({ type: "custom", customType, data }),
		};
		const ctx = {
			cwd,
			model: { id: "claude-opus-5-5" },
			sessionManager: { getBranch: () => entries },
		};

		// Process 1: pause with an approved smoke command
		const sessionBeforeRestart = new GoalResumePreflightSession();
		sessionBeforeRestart.beforeLifecycle(
			"pause",
			goal,
			ctx,
			omk,
			{ approvedCommand: () => "npm test", requiredTools: () => ["read"] },
			undefined,
		);
		expect(entries).toHaveLength(1);
		expect(entries[0].customType).toBe(GOAL_RESUME_PREFLIGHT_SNAPSHOT_ENTRY);

		// Mutate workspace while stopped, then simulate process restart with a brand-new instance
		await writeFile(join(cwd, "README.md"), "changed-after-crash\n");
		const sessionAfterRestart = new GoalResumePreflightSession();
		expect(() =>
			sessionAfterRestart.beforeLifecycle(
				"resume",
				goal,
				ctx,
				omk,
				{ approvedCommand: () => undefined, requiredTools: () => ["read"] },
				undefined,
			),
		).toThrow(/workspace-drifted[\s\S]*approval-not-restored/);

		// Restore workspace and re-approve command -> resume succeeds and clears persisted snapshot
		await writeFile(join(cwd, "README.md"), "v1\n");
		const note = sessionAfterRestart.beforeLifecycle(
			"resume",
			goal,
			ctx,
			omk,
			{ approvedCommand: () => "npm test", requiredTools: () => ["read"] },
			undefined,
		);
		expect(note).toBeUndefined();
		expect(recoverPersistedPreflightSnapshot(entries, goalKeyOf(goal))).toBeUndefined();
	});

	it("blocks resume on unresolved outcome-unknown autonomy stop and lingering child processes", async () => {
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
		const cwd = await gitRepo();
		const goal = createDurableGoal({ id: "g-signals", objective: "check blockers", maxRounds: 3, now: NOW });
		const entries: CustomEntry[] = [
			{
				type: "custom",
				customType: "goal_autonomy_stop",
				data: {
					goalId: goal.ref.id,
					createdAt: goal.createdAt,
					reason: "outcome-unknown",
					round: 1,
					revision: 2,
				},
			},
		];
		expect(collectUnresolvedUnknownSideEffects(entries, goal)).toEqual(["outcome-unknown:r1:rev2"]);

		const session = new GoalResumePreflightSession({ getActiveChildCount: () => 1 });
		const ctx = { cwd, model: { id: "m1" }, sessionManager: { getBranch: () => entries } };
		const omk = { getActiveTools: () => ["read"] };
		expect(() =>
			session.beforeLifecycle(
				"resume",
				goal,
				ctx,
				omk,
				{ approvedCommand: () => undefined, requiredTools: () => [] },
				undefined,
			),
		).toThrow(/unknown-side-effect[\s\S]*lingering-child-process/);

		// After an explicit autonomy resume marker and zero active children, resume is allowed
		entries.push({
			type: "custom",
			customType: "goal_autonomy_resume",
			data: { goalId: goal.ref.id, createdAt: goal.createdAt },
		});
		const cleanSession = new GoalResumePreflightSession({ getActiveChildCount: () => 0 });
		expect(
			cleanSession.beforeLifecycle(
				"resume",
				goal,
				ctx,
				omk,
				{ approvedCommand: () => undefined, requiredTools: () => [] },
				undefined,
			),
		).toBeUndefined();
	});

	it("writes no session entries when OMK_GOAL_RESUME_PREFLIGHT is off", async () => {
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "0");
		const cwd = await gitRepo();
		const goal = createDurableGoal({ id: "g-off", objective: "flag off", maxRounds: 2, now: NOW });
		const entries: CustomEntry[] = [];
		const session = new GoalResumePreflightSession({ getActiveChildCount: () => 3 });
		session.beforeLifecycle(
			"pause",
			goal,
			{ cwd, sessionManager: { getBranch: () => entries } },
			{ appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) },
			{ approvedCommand: () => "npm test", requiredTools: () => [] },
			undefined,
		);
		session.beforeLifecycle(
			"resume",
			goal,
			{ cwd, sessionManager: { getBranch: () => entries } },
			{ appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) },
			{ approvedCommand: () => undefined, requiredTools: () => [] },
			undefined,
		);
		expect(entries).toEqual([]);
	});

	it("forwards acknowledged and receiptMatches through beforeLifecycle while keeping lingering children hard-blocked", async () => {
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
		const cwd = await gitRepo();
		const base = createDurableGoal({ id: "g-ack", objective: "unified ack", maxRounds: 3, now: NOW });
		const generation = computeDurableGoalGeneration(base);
		const goal = {
			...base,
			evidence: [{ id: "rec-1", digest: "d-1", capturedAt: NOW, goalGeneration: generation }],
		};
		const entries: CustomEntry[] = [];
		const omk = {
			getActiveTools: () => ["read"],
			appendEntry: (customType: string, data?: unknown) => entries.push({ type: "custom", customType, data }),
		};
		const ctx = { cwd, model: { id: "m1" }, sessionManager: { getBranch: () => entries } };
		const acceptance = { approvedCommand: () => undefined, requiredTools: () => [] };

		const fakePid = 999_992;
		trackDetachedChildPid(fakePid);
		try {
			const session = new GoalResumePreflightSession({ getActiveChildCount: getTrackedDetachedChildCount });
			session.beforeLifecycle("pause", goal, ctx, omk, acceptance, undefined);
			await writeFile(join(cwd, "README.md"), "drifted\n");

			// Even with acknowledged: true and matching receipt, a lingering child still hard-blocks.
			expect(() =>
				session.beforeLifecycle("resume", goal, ctx, omk, acceptance, undefined, {
					acknowledged: true,
					receiptMatches: () => true,
				}),
			).toThrow(/lingering-child-process/);

			untrackDetachedChildPid(fakePid);

			// Stale receipt remains a hard blocker even with acknowledged: true.
			expect(() =>
				session.beforeLifecycle("resume", goal, ctx, omk, acceptance, undefined, {
					acknowledged: true,
					receiptMatches: () => false,
				}),
			).toThrow(/stale-receipt/);

			// Matching receipt + acknowledged: true downgrades workspace-drifted to advisory and clears snapshot.
			const report = session.beforeLifecycle("resume", goal, ctx, omk, acceptance, undefined, {
				acknowledged: true,
				receiptMatches: (id, digest) => id === "rec-1" && digest === "d-1",
			});
			expect(report).toContain("[advisory] workspace-drifted");
			expect(recoverPersistedPreflightSnapshot(entries, goalKeyOf(goal))).toBeUndefined();
		} finally {
			untrackDetachedChildPid(fakePid);
		}
	});

	it("runGoalLifecyclePreflight delegates to session hooks (active children & unknown side effects)", async () => {
		vi.stubEnv("OMK_GOAL_RESUME_PREFLIGHT", "1");
		const cwd = await gitRepo();
		const goal = createDurableGoal({ id: "g-delegate", objective: "delegate hooks", maxRounds: 3, now: NOW });
		const session = new GoalResumePreflightSession({
			getActiveChildCount: () => 1,
			getUnknownSideEffectIds: () => ["hook-effect-1"],
		});
		const ctx = { cwd, model: { id: "m1" }, sessionManager: { getBranch: () => [] } };
		const omk = { getActiveTools: () => ["read"] };
		const acceptance = new GoalAcceptance();

		expect(() => runGoalLifecyclePreflight(session, "resume", false, goal, ctx, omk, acceptance, undefined)).toThrow(
			/unknown-side-effect[\s\S]*lingering-child-process/,
		);

		// --ack downgrades unknown-side-effect, but lingering-child-process still hard-blocks.
		expect(() => runGoalLifecyclePreflight(session, "resume", true, goal, ctx, omk, acceptance, undefined)).toThrow(
			/lingering-child-process/,
		);
	});
});
