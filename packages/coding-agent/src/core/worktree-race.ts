import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMorphFamily } from "omk-protocol";
import { HARNESS_PARETO_DEFAULTS } from "./harness-loop/defaults.ts";
import { estimateTextTokens } from "./tool-morphing/cross-provider-handoff.ts";
import { countWorktreeDiffLines, seedWorktreeWithDirtyState } from "./worktree-race-git.ts";

export { countWorktreeDiffLines } from "./worktree-race-git.ts";

export const WORKTREE_RACE_ENV = "OMK_WORKTREE_RACE";

export function isWorktreeRaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[WORKTREE_RACE_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

/** Bound read-only parallel exploration summaries returned to the parent context (<=300 tokens). */
export function boundReadonlyExploreSummary(
	rawSummary: string,
	maxTokens = HARNESS_PARETO_DEFAULTS.READONLY_EXPLORE_MAX_TOKENS,
): string {
	const trimmed = rawSummary.trim();
	if (estimateTextTokens(trimmed) <= maxTokens) return trimmed;
	const charCap = Math.max(64, maxTokens * 4 - 16);
	return `${trimmed.slice(0, charCap)}...[bounded]`;
}

function isGroupAlive(pid: number): "alive" | "gone" | "unknown" {
	if (process.platform === "win32" || pid < 1) return "gone";
	try {
		process.kill(-pid, 0);
		return "alive";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
	}
}

/** Terminate and reclaim a losing lane's entire process group (SIGTERM -> grace -> SIGKILL). */
export async function reclaimProcessGroup(
	pid: number,
	graceMs = 200,
): Promise<"reclaimed" | "already_gone" | "unconfirmed"> {
	if (!Number.isInteger(pid) || pid < 1) return "already_gone";
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			});
			killer.unref();
			return "reclaimed";
		} catch {
			return "unconfirmed";
		}
	}

	if (isGroupAlive(pid) === "gone") return "already_gone";
	try {
		process.kill(-pid, "SIGTERM");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return "already_gone";
	}

	const deadline = performance.now() + Math.max(10, graceMs);
	while (performance.now() < deadline) {
		if (isGroupAlive(pid) === "gone") return "reclaimed";
		await new Promise((resolve) => setTimeout(resolve, 15));
	}

	try {
		process.kill(-pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return "reclaimed";
	}
	await new Promise((resolve) => setTimeout(resolve, 15));
	return isGroupAlive(pid) === "gone" ? "reclaimed" : "unconfirmed";
}

export interface WorktreeRaceLaneContext {
	readonly laneId: string;
	readonly family: ModelMorphFamily;
	readonly worktreePath: string;
	readonly signal: AbortSignal;
	readonly registerProcessGroup: (pid: number) => void;
}

export interface WorktreeRaceLaneOutcome {
	readonly laneId: string;
	readonly family: ModelMorphFamily;
	readonly passed: boolean;
	readonly diffLines: number;
	readonly durationMs: number;
	readonly patchDiff: string;
	readonly error?: string;
}

export interface WorktreeRaceResult {
	readonly triggered: boolean;
	readonly winner: WorktreeRaceLaneOutcome | null;
	readonly outcomes: readonly WorktreeRaceLaneOutcome[];
	readonly reclaimedLoserPids: readonly number[];
	readonly reason: string;
}

/** Among passing lanes, prefer fewer diff lines, breaking ties by faster duration. */
export function selectRaceWinner(outcomes: readonly WorktreeRaceLaneOutcome[]): WorktreeRaceLaneOutcome | null {
	const passing = outcomes.filter((o) => o.passed);
	if (passing.length === 0) return null;
	return [...passing].sort((a, b) => a.diffLines - b.diffLines || a.durationMs - b.durationMs)[0] ?? null;
}

export interface RunWorktreeRaceOptions {
	readonly repoCwd: string;
	readonly verifyStallCount: number;
	readonly families: readonly [ModelMorphFamily, ModelMorphFamily];
	readonly force?: boolean;
	readonly runLane: (ctx: WorktreeRaceLaneContext) => Promise<{ readonly passed: boolean; readonly error?: string }>;
}

/**
 * Best-of-2 Cross-Family Speculative Worktree Racing.
 * Fires on hard stalls (`verifyStallCount >= 3`) unless forced, mirrors dirty workspace edits
 * into 2 isolated git worktrees, aborts and reclaims every PGID of the losing lane once a lane
 * passes, and selects the passing lane with fewer diff lines if both complete.
 */
export async function runBestOf2WorktreeRace(options: RunWorktreeRaceOptions): Promise<WorktreeRaceResult> {
	if (!options.force && options.verifyStallCount < HARNESS_PARETO_DEFAULTS.VERIFY_STALL_RACE_K) {
		return {
			triggered: false,
			winner: null,
			outcomes: [],
			reclaimedLoserPids: [],
			reason: `verifyStallCount=${options.verifyStallCount} < ${HARNESS_PARETO_DEFAULTS.VERIFY_STALL_RACE_K}`,
		};
	}

	const raceRoot = mkdtempSync(join(tmpdir(), "omk-race-"));
	const lanePaths = [join(raceRoot, "lane-0"), join(raceRoot, "lane-1")];
	const controllers = [new AbortController(), new AbortController()];
	const lanePids: readonly [Set<number>, Set<number>] = [new Set(), new Set()];
	const reclaimedSet = new Set<number>();

	const reclaimLane = async (idx: 0 | 1): Promise<void> => {
		for (const pid of lanePids[idx]) {
			if (reclaimedSet.has(pid)) continue;
			await reclaimProcessGroup(pid);
			reclaimedSet.add(pid);
		}
	};

	try {
		for (const wtPath of lanePaths) {
			execFileSync("git", ["worktree", "add", "--detach", wtPath, "HEAD"], {
				cwd: options.repoCwd,
				stdio: ["ignore", "ignore", "pipe"],
				timeout: 15_000,
			});
			seedWorktreeWithDirtyState(options.repoCwd, wtPath);
		}

		const outcomes: Array<WorktreeRaceLaneOutcome | undefined> = [undefined, undefined];
		let firstPassIndex: number | undefined;

		const runOne = async (idx: 0 | 1): Promise<void> => {
			const started = performance.now();
			const laneId = `race-${idx}-${options.families[idx]}`;
			try {
				const res = await options.runLane({
					laneId,
					family: options.families[idx],
					worktreePath: lanePaths[idx],
					signal: controllers[idx].signal,
					registerProcessGroup: (pid) => {
						lanePids[idx].add(pid);
						if (controllers[idx].signal.aborted) {
							void reclaimProcessGroup(pid).then(() => reclaimedSet.add(pid));
						}
					},
				});
				const durationMs = Math.round(performance.now() - started);
				const { diffLines, patchDiff } = countWorktreeDiffLines(lanePaths[idx]);
				outcomes[idx] = {
					laneId,
					family: options.families[idx],
					passed: res.passed,
					diffLines,
					durationMs,
					patchDiff,
					...(res.error ? { error: res.error } : {}),
				};
				if (res.passed && firstPassIndex === undefined) {
					firstPassIndex = idx;
					const other: 0 | 1 = idx === 0 ? 1 : 0;
					controllers[other].abort();
					await reclaimLane(other);
				}
			} catch (error) {
				outcomes[idx] = {
					laneId,
					family: options.families[idx],
					passed: false,
					diffLines: Number.MAX_SAFE_INTEGER,
					durationMs: Math.round(performance.now() - started),
					patchDiff: "",
					error: error instanceof Error ? error.message : String(error),
				};
			}
		};

		await Promise.all([runOne(0), runOne(1)]);
		const settled = outcomes.filter((o): o is WorktreeRaceLaneOutcome => o !== undefined);
		const winner = selectRaceWinner(settled);

		for (const idx of [0, 1] as const) {
			if (!winner || outcomes[idx]?.laneId !== winner.laneId) {
				await reclaimLane(idx);
			}
		}

		return {
			triggered: true,
			winner,
			outcomes: settled,
			reclaimedLoserPids: [...reclaimedSet],
			reason: winner
				? `winner=${winner.laneId} (${winner.diffLines} diff lines, ${winner.durationMs}ms)`
				: "no_passing_lane",
		};
	} finally {
		for (const wtPath of lanePaths) {
			try {
				execFileSync("git", ["worktree", "remove", "--force", wtPath], {
					cwd: options.repoCwd,
					stdio: ["ignore", "ignore", "ignore"],
					timeout: 10_000,
				});
			} catch {
				// Fallback removal handles incomplete worktree creation.
			}
		}
		rmSync(raceRoot, { recursive: true, force: true });
	}
}
