import { type ChildProcess, spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { laneResult } from "../examples/extensions/subagent/graph-result.ts";
import { reclaimProcessGroup } from "../examples/extensions/subagent/managed-process-tree.ts";
import { createSubagentLaneAuthority } from "../src/core/subagent-lane-authority.ts";
import { readProcessGroupCpuTicks } from "../src/core/tools/bash-local-operations.ts";
import { WorkloadPermitPool } from "../src/core/workload-permit-pool.ts";

const owned: number[] = [];
afterEach(() => {
	for (const pid of owned.splice(0)) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// Group already gone.
		}
	}
});

function group(script: string): ChildProcess {
	const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" });
	owned.push(child.pid as number);
	return child;
}

const waitFor = async (check: () => boolean, ms: number) => {
	const deadline = Date.now() + ms;
	while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
};

/** capacity=1 authority whose only lane never settles; returns the pool and a probe for the next lane. */
async function dispatchPending(pid: number, idleMs: number) {
	const pool = new WorkloadPermitPool({ capacity: 1 });
	const authority = createSubagentLaneAuthority({
		runId: "idle-reclaim",
		decision: null,
		permitPool: pool,
		inventory: { tools: [], skills: [], mcp: [], hooks: [] },
		noteDetachedChild: () => () => {},
	});
	const lanes = [{ id: "a", role: "executor" as const, task: "a", agentName: "test-agent" }];
	await authority.dispatchLanes({
		lanes,
		heavyLaneIds: new Set(["a"]),
		launchLane: async () => ({
			status: "unsettled",
			settlement: new Promise<void>(() => {}),
			reclaim: () => reclaimProcessGroup(pid, { graceMs: 150, verifyMs: 3_000 }),
			idleReclaim: { idleMs, activity: () => readProcessGroupCpuTicks(pid) },
		}),
	});
	return { pool, authority, lanes };
}

describe.skipIf(process.platform !== "linux")("idle watchdog reclaims a forever-pending unsettled lane", () => {
	it("reclaims an idle group and lets the next lane in a capacity=1 pool start", async () => {
		const child = group("sleep 1000 & sleep 1000");
		const { pool, authority, lanes } = await dispatchPending(child.pid as number, 300);
		expect(pool.snapshot().activeWeight).toBe(1);
		await waitFor(() => pool.snapshot().activeWeight === 0, 5_000);
		expect(pool.snapshot().activeWeight).toBe(0);
		let secondRan = false;
		const next = await authority.dispatchLanes({
			lanes,
			launchLane: async () => {
				secondRan = true;
			},
		});
		expect(next.blockers).toEqual([]);
		expect(secondRan).toBe(true);
	}, 15_000);

	it("keeps the reservation while the group keeps using CPU", async () => {
		const child = group(`"${process.execPath}" -e "while(true){}"`);
		const { pool } = await dispatchPending(child.pid as number, 300);
		await new Promise((resolve) => setTimeout(resolve, 1_200));
		expect(pool.snapshot().activeWeight).toBe(1);
	}, 10_000);

	it("attaches a CPU-based idle reclaim to detached managed-process lanes", () => {
		const lane = laneResult({
			agent: "a",
			agentSource: "unknown",
			task: "t",
			exitCode: 124,
			messages: [],
			stderr: "",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			process: {
				pid: 4242,
				exitCode: 124,
				signal: null,
				reason: "cutoff",
				elapsedMs: 1,
				cleanup: { termSent: true, killSent: true, processGroup: true },
				terminationObserved: false,
				settlement: new Promise<void>(() => {}),
			},
		}) as { idleReclaim?: { idleMs: number; activity: unknown } };
		expect(lane.idleReclaim?.idleMs).toBeGreaterThan(0);
		expect(typeof lane.idleReclaim?.activity).toBe("function");
	});
});
