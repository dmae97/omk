import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { laneResult } from "../examples/extensions/subagent/graph-result.ts";
import { reclaimProcessGroup } from "../examples/extensions/subagent/managed-process-tree.ts";
import { createSubagentLaneAuthority } from "../src/core/subagent-lane-authority.ts";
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

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/** Detached shell whose grandchild ignores SIGTERM; resolves after the grandchild installed its handler. */
async function spawnResistantGroup(): Promise<{ child: ChildProcess; grandchild: number }> {
	const grandchildScript = `process.on("SIGTERM",()=>{});console.log(process.pid);setInterval(()=>{},1000)`;
	const child = spawn("/bin/sh", ["-c", `"${process.execPath}" -e '${grandchildScript}'; sleep 1000`], {
		detached: true,
		stdio: ["ignore", "pipe", "ignore"],
	});
	owned.push(child.pid as number);
	const line = await new Promise<string>((resolve) => {
		createInterface({ input: child.stdout as NodeJS.ReadableStream }).once("line", resolve);
	});
	return { child, grandchild: Number(line) };
}

describe.skipIf(process.platform === "win32")("reclaimProcessGroup with real processes", () => {
	it("escalates to SIGKILL and confirms death only after ESRCH", async () => {
		const { child, grandchild } = await spawnResistantGroup();
		const proof = await reclaimProcessGroup(child.pid as number, { graceMs: 150, verifyMs: 3_000 });
		expect(proof).toEqual({ confirmedDead: true, escalation: "SIGKILL" });
		expect(isAlive(grandchild)).toBe(false);
	});

	it("reports confirmedDead for an already empty group without signalling", async () => {
		const child = spawn("/bin/sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });
		await new Promise((resolve) => child.once("close", resolve));
		expect(await reclaimProcessGroup(child.pid as number)).toEqual({ confirmedDead: true, escalation: "none" });
	});

	it("unblocks a capacity=1 pool once a rejected settlement's group is reclaimed", async () => {
		const { child, grandchild } = await spawnResistantGroup();
		const pid = child.pid as number;
		let reject: (error: Error) => void = () => {};
		const settlement = new Promise<void>((_resolve, rejectPromise) => {
			reject = rejectPromise;
		});
		const pool = new WorkloadPermitPool({ capacity: 1 });
		const authority = createSubagentLaneAuthority({
			runId: "reclaim-real",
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
				settlement,
				reclaim: () => reclaimProcessGroup(pid, { graceMs: 150, verifyMs: 3_000 }),
			}),
		});
		expect(pool.snapshot().activeWeight).toBe(1);
		expect(isAlive(grandchild)).toBe(true);

		reject(new Error("close not confirmed"));
		await settlement.catch(() => {});
		const deadline = Date.now() + 5_000;
		while (pool.snapshot().activeWeight !== 0 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		expect(pool.snapshot().activeWeight).toBe(0);
		expect(isAlive(grandchild)).toBe(false);

		let secondRan = false;
		const next = await authority.dispatchLanes({
			lanes,
			heavyLaneIds: new Set(["a"]),
			launchLane: async () => {
				secondRan = true;
			},
		});
		expect(next.blockers).toEqual([]);
		expect(secondRan).toBe(true);
	}, 15_000);

	it("attaches a group reclaim to unsettled managed-process lane results", () => {
		const settlement = new Promise<void>(() => {});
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
				settlement,
			},
		});
		expect(lane).toMatchObject({ status: "unsettled", settlement });
		expect(typeof (lane as { reclaim?: unknown }).reclaim).toBe("function");
	});
});
