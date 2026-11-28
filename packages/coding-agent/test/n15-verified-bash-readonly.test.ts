import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setPlanReadOnlyActive } from "../src/core/plan-host-boundary.ts";
import { detectSandboxBackend } from "../src/core/sandbox/backend.ts";
import { createDefaultBashSandboxPreflight } from "../src/core/sandbox/default-policy.ts";
import type { SandboxBackendStatus } from "../src/core/sandbox/policy.ts";
import type { SandboxedSpawnRequest } from "../src/core/sandbox/spawn.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionBashRuntime } from "../src/core/session-bash-runtime.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createBashToolDefinition, createLocalBashOperations } from "../src/core/tools/bash.ts";
import { createVerifiedBashOperations } from "../src/core/verified-bash-adapter.ts";
import { EvidenceReceiptStore } from "../src/guardrails/evidence-receipt-store.ts";
import { ReplayLedgerManager } from "../src/guardrails/evidence-system.ts";
import { VerifiedEvidenceExecutor } from "../src/guardrails/verified-executor.ts";
import { createTestResourceLoader } from "./utilities.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return realpathSync(dir);
}

function hasReadOnlyWorkspaceMount(argv: readonly string[], target: string): boolean {
	for (let i = 0; i + 1 < argv.length; i++) {
		if (argv[i] === "--remount-ro" && argv[i + 1] === target) return true;
		if (i + 2 < argv.length && argv[i] === "--ro-bind" && argv[i + 1] === target && argv[i + 2] === target)
			return true;
	}
	return false;
}

describe("N15: verified-bash adapter preserves readOnly through request to execution", () => {
	it("produces --ro-bind through createVerifiedBashOperations matching direct createLocalBashOperations", async () => {
		const dir = makeTempDir("omk-n15-ro-");
		const fakeBwrapBackend: SandboxBackendStatus = {
			platform: "linux",
			backendAvailable: true,
			domainAllowlistAvailable: false,
		};
		const basePreflight = createDefaultBashSandboxPreflight(dir, "enforce", fakeBwrapBackend);
		expect(basePreflight).toBeDefined();

		const directDecisions: SandboxedSpawnRequest[] = [];
		const ac1 = new AbortController();
		const directOps = createLocalBashOperations({
			sandboxPolicy: {
				...basePreflight!,
				onSpawnDecision: (decision) => {
					directDecisions.push(decision);
					ac1.abort();
				},
			},
		});
		await expect(
			directOps.exec("echo hi", dir, { onData: () => {}, signal: ac1.signal, readOnly: true }),
		).rejects.toThrow(/aborted/i);

		const adapterDecisions: SandboxedSpawnRequest[] = [];
		const ac2 = new AbortController();
		const innerOps = createLocalBashOperations({
			sandboxPolicy: {
				...basePreflight!,
				onSpawnDecision: (decision) => {
					adapterDecisions.push(decision);
					ac2.abort();
				},
			},
		});
		const ledger = new ReplayLedgerManager("goal-n15", join(dir, "ledger.jsonl"));
		const evidenceExecutor = new VerifiedEvidenceExecutor({
			store: new EvidenceReceiptStore(join(dir, "receipts")),
			ledger,
		});
		const verifiedOps = createVerifiedBashOperations(innerOps, {
			evidenceExecutor,
			goalId: "goal-n15",
			shell: "/bin/sh",
			workspaceScope: { root: dir, artifactPaths: [] },
		});
		await expect(
			verifiedOps.exec("echo hi", dir, { onData: () => {}, signal: ac2.signal, readOnly: true }),
		).rejects.toThrow(/aborted/i);

		expect(directDecisions.length).toBe(1);
		expect(adapterDecisions.length).toBe(1);
		const d1 = directDecisions[0];
		const d2 = adapterDecisions[0];
		if (!d1?.allowed || !d2?.allowed) throw new Error("expected allowed sandbox decisions");
		const directArgv = d1.argv;
		const adapterArgv = d2.argv;

		// Direct call enforces read-only workspace mount (--ro-bind or --remount-ro)
		expect(hasReadOnlyWorkspaceMount(directArgv, dir)).toBe(true);

		// Adapter call MUST produce the exact same read-only argv
		expect(hasReadOnlyWorkspaceMount(adapterArgv, dir)).toBe(true);
		expect(adapterArgv).toEqual(directArgv);
	});

	it("forwards readOnly through createBashToolDefinition + createVerifiedBashOperations under /plan read-only mode", async () => {
		const dir = makeTempDir("omk-n15-tool-");
		const seenReadOnly: Array<boolean | undefined> = [];
		const innerOps = {
			exec: async (_command: string, _cwd: string, options: { readOnly?: boolean; onData: (d: Buffer) => void }) => {
				seenReadOnly.push(options.readOnly);
				options.onData(Buffer.from("ok\n"));
				return { exitCode: 0 };
			},
		};
		const ledger = new ReplayLedgerManager("goal-n15-tool", join(dir, "ledger.jsonl"));
		const evidenceExecutor = new VerifiedEvidenceExecutor({
			store: new EvidenceReceiptStore(join(dir, "receipts")),
			ledger,
		});
		const verifiedOps = createVerifiedBashOperations(innerOps, {
			evidenceExecutor,
			goalId: "goal-n15-tool",
			shell: "/bin/sh",
			workspaceScope: { root: dir, artifactPaths: [] },
		});
		const tool = createBashToolDefinition(dir, { operations: verifiedOps });
		const sessionId = "n15-plan-session";
		setPlanReadOnlyActive(sessionId, true);
		try {
			await tool.execute("tc-1", { command: "echo safe" }, undefined, undefined, {
				sessionManager: { getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
			} as never);
			expect(seenReadOnly).toEqual([true]);
		} finally {
			setPlanReadOnlyActive(sessionId, false);
		}
	});

	it("forwards readOnly through SessionBashRuntime.executeVerified", async () => {
		const dir = makeTempDir("omk-n15-runtime-");
		const ledger = new ReplayLedgerManager("goal-n15-rt", join(dir, "ledger.jsonl"));
		const runtime = new SessionBashRuntime({
			cwd: dir,
			getExecutionCwd: () => dir,
			getSessionFile: () => join(dir, "session.jsonl"),
			replayLedger: ledger,
			replayGoalId: "goal-n15-rt",
			replayLaneId: undefined,
			configuredSandboxPreflight: undefined,
			appendReplayEvent: () => {},
		});
		const seenReadOnly: Array<boolean | undefined> = [];
		const ac = new AbortController();
		const res = await runtime.executeVerified({
			resolvedCommand: "echo hi",
			cwd: dir,
			shellPath: undefined,
			readOnly: true,
			operations: {
				exec: async (_cmd, _cwd, opts) => {
					seenReadOnly.push(opts.readOnly);
					opts.onData(Buffer.from("hi\n"));
					return { exitCode: 0 };
				},
			},
			signal: ac.signal,
			onChunk: () => {},
		});
		expect(res?.exitCode).toBe(0);
		expect(seenReadOnly).toEqual([true]);
	});

	it("denies filesystem writes on the default persistent AgentSession bash path under /plan read-only mode", async () => {
		const root = makeTempDir("omk-n15-session-");
		const workDir = join(root, "workspace");
		const sessionDir = join(root, "sessions");
		const agentDir = join(root, "agent");
		mkdirSync(workDir, { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const prevVerified = process.env.OMK_VERIFIED_BASH;
		const prevSandbox = process.env.OMK_BASH_SANDBOX;
		delete process.env.OMK_VERIFIED_BASH;
		process.env.OMK_BASH_SANDBOX = "enforce";

		const sessionManager = SessionManager.create(workDir, sessionDir);
		const { session } = await createAgentSession({
			cwd: workDir,
			agentDir,
			sessionManager,
			resourceLoader: createTestResourceLoader(),
		});
		const sessionId = session.sessionManager.getSessionId();
		setPlanReadOnlyActive(sessionId, true);
		try {
			const bashTool = session.agent.state.tools.find((t) => t.name === "bash");
			expect(bashTool).toBeDefined();

			const probeFile = join(workDir, "should-not-exist.txt");
			const backend = detectSandboxBackend();
			if (backend.backendAvailable) {
				await expect(
					bashTool!.execute(
						"tc-ro-write",
						{ command: `node -e 'require("node:fs").writeFileSync("should-not-exist.txt","x")'` },
						undefined,
						undefined,
					),
				).rejects.toThrow(/EROFS|read-only|Command exited|permission denied|sandbox/i);
				expect(existsSync(probeFile)).toBe(false);
			}
		} finally {
			setPlanReadOnlyActive(sessionId, false);
			session.dispose();
			if (prevVerified === undefined) delete process.env.OMK_VERIFIED_BASH;
			else process.env.OMK_VERIFIED_BASH = prevVerified;
			if (prevSandbox === undefined) delete process.env.OMK_BASH_SANDBOX;
			else process.env.OMK_BASH_SANDBOX = prevSandbox;
		}
	});
});
