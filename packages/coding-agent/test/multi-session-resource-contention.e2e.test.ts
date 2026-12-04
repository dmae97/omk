import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MultiSessionResourceLedger } from "../src/core/multi-session-resource-ledger.ts";

const allocatorModuleUrl = new URL("../src/core/fleet-session-allocator.ts", import.meta.url).href;
const workerScript = `
import { SessionFleetCoordinator } from ${JSON.stringify(allocatorModuleUrl)};
const sid = process.env.WORKER_SID;
const holdMs = Number(process.env.WORKER_HOLD_MS || "1500");
const coord = new SessionFleetCoordinator();
try {
	coord.admitAndHeartbeat(sid, Number(process.env.WORKER_TOKENS || "10"));
	process.stdout.write(JSON.stringify({ sid, status: "admitted", pid: process.pid }) + "\\n");
	setTimeout(() => {
		coord.release(sid);
		process.exit(0);
	}, holdMs);
} catch (err) {
	process.stdout.write(JSON.stringify({ sid, status: "denied", code: err?.code, message: String(err?.message || err) }) + "\\n");
	process.exit(0);
}
`;

interface WorkerOutcome {
	readonly sid: string;
	readonly status: "admitted" | "denied";
	readonly pid?: number;
	readonly code?: string;
	readonly message?: string;
}

function spawnWorker(
	leaseDir: string,
	sid: string,
	limits: Record<string, string>,
	holdMs = 1500,
): { child: ChildProcess; firstLine: Promise<WorkerOutcome> } {
	const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
		env: {
			...process.env,
			OMK_FLEET_LEDGER: "1",
			OMK_FLEET_LEDGER_DIR: leaseDir,
			WORKER_SID: sid,
			WORKER_HOLD_MS: String(holdMs),
			...limits,
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const firstLine = new Promise<WorkerOutcome>((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		child.stdout?.on("data", (chunk) => {
			stdout += chunk.toString();
			const nl = stdout.indexOf("\n");
			if (nl !== -1) {
				try {
					resolve(JSON.parse(stdout.slice(0, nl)) as WorkerOutcome);
				} catch (err) {
					reject(err);
				}
			}
		});
		child.stderr?.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.once("exit", (code) => {
			if (!stdout.includes("\n")) reject(new Error(`worker ${sid} exited ${code} without output: ${stderr}`));
		});
	});
	return { child, firstLine };
}

describe("P0-3: multi-session live cross-process resource contention", () => {
	let leaseDir: string;
	const children: ChildProcess[] = [];

	beforeEach(() => {
		leaseDir = mkdtempSync(join(tmpdir(), "omk-p0-3-contention-"));
	});

	afterEach(async () => {
		for (const child of children.splice(0)) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
		rmSync(leaseDir, { recursive: true, force: true });
	});

	it("enforces OMK_FLEET_MAX_CPU_SLOTS=3 across 6 simultaneous child processes and reclaims slots after SIGKILL", async () => {
		const limits = { OMK_FLEET_MAX_CPU_SLOTS: "3" };
		const spawned = Array.from({ length: 6 }, (_, i) => {
			const w = spawnWorker(leaseDir, `worker-${i + 1}`, limits, 4000);
			children.push(w.child);
			return w;
		});
		const outcomes = await Promise.all(spawned.map((w) => w.firstLine));
		const admitted = outcomes.filter((o) => o.status === "admitted");
		const denied = outcomes.filter((o) => o.status === "denied");

		expect(admitted).toHaveLength(3);
		expect(denied).toHaveLength(3);
		expect(denied.every((o) => o.code === "fleet_budget_denied")).toBe(true);

		const ledger = new MultiSessionResourceLedger(leaseDir);
		const midSnapshot = ledger.snapshot();
		expect(midSnapshot.activeSessions).toBe(3);
		expect(midSnapshot.totalCpuSlots).toBe(3);

		// Corrupt one extra lease file to prove torn JSON never blocks sibling admission.
		writeFileSync(join(leaseDir, "corrupt-peer.json"), "{not-valid-json", "utf8");

		// SIGKILL one admitted holder; its dead-PID lease must be pruned so worker-7 acquires the freed slot.
		const victim = spawned.find((w) => w.child.pid === admitted[0]?.pid);
		expect(victim).toBeDefined();
		const exited = new Promise<void>((resolve) => victim!.child.once("exit", () => resolve()));
		victim!.child.kill("SIGKILL");
		await exited;

		const replacement = spawnWorker(leaseDir, "worker-7", limits, 500);
		children.push(replacement.child);
		const replacementOutcome = await replacement.firstLine;
		expect(replacementOutcome.status).toBe("admitted");

		const afterSnapshot = ledger.snapshot();
		expect(afterSnapshot.activeSessions).toBe(3);
		expect(afterSnapshot.totalCpuSlots).toBe(3);
	}, 20000);

	it("reserves 10 tokens once and admits the denied process after unused release", async () => {
		const script = `
import { SessionFleetCoordinator } from ${JSON.stringify(allocatorModuleUrl)};
const fleet = new SessionFleetCoordinator();
const sid = 'worker-' + process.pid;
process.on('message', command => {
	if (command === 'release') { fleet.release(sid); process.send('released'); return; }
	try { process.send(fleet.admitAndHeartbeat(sid, 10).allocatedTokenCap); }
	catch (e) { process.send(e.decision?.reasons ?? String(e)); }
});
process.send('ready');`;
		const workers = await Promise.all([0, 1].map(async () => {
			const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
				env: { ...process.env, OMK_FLEET_LEDGER_DIR: leaseDir, OMK_FLEET_LEDGER: "1", OMK_FLEET_MAX_TOKENS: "10", OMK_FLEET_MAX_CPU_SLOTS: "2", OMK_FLEET_MAX_RSS_BYTES: "" },
				stdio: ["ignore", "ignore", "inherit", "ipc"],
			});
			children.push(child);
			expect((await once(child, "message"))[0]).toBe("ready");
			return async (command: "reserve" | "release") => {
				const reply = once(child, "message");
				child.send(command);
				return (await reply)[0];
			};
		}));
		const grants = await Promise.all(workers.map((worker) => worker("reserve")));
		expect(grants.filter((grant) => grant === 10)).toHaveLength(1);
		const winner = grants.indexOf(10);
		expect(grants[1 - winner]).toEqual(["fleet.tokens.exhausted"]);
		expect(await workers[winner]!("release")).toBe("released");
		expect(await workers[1 - winner]!("reserve")).toBe(10);
	}, 15000);
	it("denies excess concurrent token requests once peer token usage hits OMK_FLEET_MAX_TOKENS", async () => {
		const ledger = new MultiSessionResourceLedger(leaseDir);
		ledger.heartbeat({
			sessionId: "peer-heavy",
			pid: process.pid,
			rssBytes: 64 * 1024 * 1024,
			cpuSlots: 1,
			tokensUsed: 1000,
			updatedAtMs: Date.now(),
		});
		const w = spawnWorker(leaseDir, "worker-over-token", { OMK_FLEET_MAX_TOKENS: "1000", WORKER_TOKENS: "50" }, 500);
		children.push(w.child);
		const outcome = await w.firstLine;
		expect(outcome.status).toBe("denied");
		expect(outcome.code).toBe("fleet_budget_denied");
		expect(outcome.message).toContain("fleet.tokens.exhausted");
	}, 15000);
});
