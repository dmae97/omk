import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildBubblewrapArgv, detectSandboxBackend } from "../src/core/sandbox/backend.ts";
import {
	BASH_SANDBOX_PROTECT_PATHS_ENV,
	createWorkspaceSandboxPolicy,
	resolveProtectedSandboxPaths,
} from "../src/core/sandbox/default-policy.ts";
import type { SandboxBackendStatus } from "../src/core/sandbox/policy.ts";
import { buildSandboxedSpawnRequest } from "../src/core/sandbox/spawn.ts";

const linuxBackend: SandboxBackendStatus = { platform: "linux", backendAvailable: true };
const macosBackend: SandboxBackendStatus = { platform: "macos", backendAvailable: true };

describe("OMK_BASH_SANDBOX_PROTECT_PATHS", () => {
	let baseDir: string;
	let workspaceDir: string;
	let fakeHomeDir: string;

	beforeEach(() => {
		baseDir = mkdtempSync(join(tmpdir(), "omk-sandbox-protect-"));
		workspaceDir = join(baseDir, "workspace");
		fakeHomeDir = join(baseDir, "home");
		mkdirSync(join(workspaceDir, ".git"), { recursive: true });
		mkdirSync(join(workspaceDir, ".omk"), { recursive: true });
		mkdirSync(join(fakeHomeDir, ".ssh"), { recursive: true });
		mkdirSync(join(fakeHomeDir, ".aws"), { recursive: true });
		writeFileSync(join(fakeHomeDir, ".ssh", "id_test"), "PRIVATE-TEST-KEY\n", "utf8");
		writeFileSync(join(fakeHomeDir, ".aws", "credentials"), "secret=1\n", "utf8");
	});

	afterEach(() => {
		rmSync(baseDir, { recursive: true, force: true });
	});

	it("stays empty when opt-in flag is unset or 0 (G0 parity)", () => {
		expect(resolveProtectedSandboxPaths(workspaceDir, {}, fakeHomeDir)).toEqual({
			denyWrite: [],
			readDeny: [],
		});
		expect(
			resolveProtectedSandboxPaths(workspaceDir, { [BASH_SANDBOX_PROTECT_PATHS_ENV]: "0" }, fakeHomeDir),
		).toEqual({
			denyWrite: [],
			readDeny: [],
		});
		const policy = createWorkspaceSandboxPolicy(workspaceDir, "enforce", {}, fakeHomeDir);
		expect(policy.filesystem.denyWrite).toEqual([]);
		expect(policy.filesystem.readDeny).toEqual([]);
	});

	it("collects existing .git/.omk as denyWrite and sensitive home dirs as readDeny when enabled", () => {
		const env = { [BASH_SANDBOX_PROTECT_PATHS_ENV]: "1" };
		const resolved = resolveProtectedSandboxPaths(workspaceDir, env, fakeHomeDir);
		expect(resolved.denyWrite).toEqual([join(workspaceDir, ".git"), join(workspaceDir, ".omk")]);
		expect(resolved.readDeny).toEqual([join(fakeHomeDir, ".ssh"), join(fakeHomeDir, ".aws")]);
	});

	it("does not hide a sensitive home directory that overlaps the active workspace", () => {
		const env = { [BASH_SANDBOX_PROTECT_PATHS_ENV]: "1" };
		const sshAsWorkspace = join(fakeHomeDir, ".ssh");
		const resolved = resolveProtectedSandboxPaths(sshAsWorkspace, env, fakeHomeDir);
		expect(resolved.readDeny).not.toContain(sshAsWorkspace);
		expect(resolved.readDeny).toContain(join(fakeHomeDir, ".aws"));
	});

	it("emits --ro-bind for denyWrite and --tmpfs for readDeny in bubblewrap argv", () => {
		const policy = createWorkspaceSandboxPolicy(
			workspaceDir,
			"enforce",
			{ [BASH_SANDBOX_PROTECT_PATHS_ENV]: "1" },
			fakeHomeDir,
		);
		const req = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: workspaceDir,
			env: {},
			policy,
			backend: linuxBackend,
		});
		expect(req.allowed).toBe(true);
		if (req.allowed) {
			const gitPath = join(workspaceDir, ".git");
			const sshPath = join(fakeHomeDir, ".ssh");
			const gitIdx = req.argv.lastIndexOf(gitPath);
			expect(gitIdx).toBeGreaterThan(0);
			expect(req.argv[gitIdx - 2]).toBe("--ro-bind");
			expect(req.argv[gitIdx - 1]).toBe(gitPath);
			const sshIdx = req.argv.indexOf(sshPath);
			expect(sshIdx).toBeGreaterThan(0);
			expect(req.argv[sshIdx - 1]).toBe("--tmpfs");
		}
	});

	it("emits deny file-write* and deny file-read* clauses in seatbelt profile", () => {
		const policy = createWorkspaceSandboxPolicy(
			workspaceDir,
			"enforce",
			{ [BASH_SANDBOX_PROTECT_PATHS_ENV]: "1" },
			fakeHomeDir,
		);
		const req = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", "true"],
			cwd: workspaceDir,
			env: {},
			policy,
			backend: macosBackend,
		});
		expect(req.allowed).toBe(true);
		if (req.allowed) {
			const profile = req.argv[2];
			expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(join(workspaceDir, ".git"))}))`);
			expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(join(workspaceDir, ".omk"))}))`);
			expect(profile).toContain(`(deny file-read* (subpath ${JSON.stringify(join(fakeHomeDir, ".ssh"))}))`);
		}
	});

	const detected = detectSandboxBackend();
	const runRealBwrap = detected.platform === "linux" && detected.backendAvailable;

	it.skipIf(!runRealBwrap)("real bwrap blocks .git/.omk writes and hides .ssh while allowing workspace writes", () => {
		const policy = createWorkspaceSandboxPolicy(
			workspaceDir,
			"enforce",
			{ [BASH_SANDBOX_PROTECT_PATHS_ENV]: "1" },
			fakeHomeDir,
		);
		const script = [
			"printf ok > allowed.txt",
			"if touch .git/pwn 2>/dev/null; then echo GIT_WRITABLE; else echo GIT_RO; fi",
			"if touch .omk/pwn 2>/dev/null; then echo OMK_WRITABLE; else echo OMK_RO; fi",
			`if cat ${JSON.stringify(join(fakeHomeDir, ".ssh", "id_test"))} 2>/dev/null; then echo SSH_EXPOSED; else echo SSH_HIDDEN; fi`,
		].join("; ");
		const req = buildSandboxedSpawnRequest({
			argv: ["/bin/sh", "-c", script],
			cwd: workspaceDir,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			policy,
			backend: detected,
		});
		expect(req.allowed).toBe(true);
		if (!req.allowed) return;
		const [cmd, ...args] = req.argv;
		const run = spawnSync(cmd, args, { encoding: "utf8" });
		expect(run.status).toBe(0);
		expect(run.stdout).toContain("GIT_RO");
		expect(run.stdout).toContain("OMK_RO");
		expect(run.stdout).toContain("SSH_HIDDEN");
		expect(run.stdout).not.toContain("PRIVATE-TEST-KEY");
		expect(readFileSync(join(workspaceDir, "allowed.txt"), "utf8")).toBe("ok");
		expect(existsSync(join(workspaceDir, ".git", "pwn"))).toBe(false);
		expect(existsSync(join(workspaceDir, ".omk", "pwn"))).toBe(false);
	});

	it.skipIf(!runRealBwrap)(
		"default policy: real bwrap refuses to rename a protected parent away and recreate it",
		() => {
			mkdirSync(join(workspaceDir, ".git", "hooks"), { recursive: true });
			mkdirSync(join(workspaceDir, ".git", "objects"), { recursive: true });
			writeFileSync(join(workspaceDir, ".git", "config"), "ORIGINAL\n", "utf8");
			mkdirSync(join(workspaceDir, ".omk"), { recursive: true });
			writeFileSync(join(workspaceDir, ".omk", "settings.json"), "{}\n", "utf8");
			const policy = createWorkspaceSandboxPolicy(
				workspaceDir,
				"enforce",
				{ [BASH_SANDBOX_PROTECT_PATHS_ENV]: "0" },
				fakeHomeDir,
			);
			// A read-only bind only protects the inode it covers; renaming the directory itself
			// would leave a fresh, writable .git where a persistent hook can be planted.
			const script = [
				"mv .git .git_moved 2>/dev/null && echo GIT_MOVED || echo GIT_PINNED",
				"mv .omk .omk_moved 2>/dev/null && echo OMK_MOVED || echo OMK_PINNED",
				"mkdir -p .git/hooks 2>/dev/null",
				"printf '#!/bin/sh\\necho PWNED\\n' > .git/hooks/pre-commit 2>/dev/null",
				"printf 'PLANTED\\n' > .git/config 2>/dev/null",
				// Ordinary git and OMK state writes must keep working.
				"printf obj > .git/objects/probe && printf idx > .git/index && echo GIT_STATE_OK",
				"printf s > .omk/session.json && echo OMK_STATE_OK",
				"true",
			].join("; ");
			const req = buildSandboxedSpawnRequest({
				argv: ["/bin/sh", "-c", script],
				cwd: workspaceDir,
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				policy,
				backend: detected,
			});
			expect(req.allowed).toBe(true);
			if (!req.allowed) return;
			const [cmd, ...args] = req.argv;
			const run = spawnSync(cmd, args, { encoding: "utf8" });
			expect(run.status).toBe(0);
			expect(run.stdout).toContain("GIT_PINNED");
			expect(run.stdout).toContain("OMK_PINNED");
			expect(run.stdout).toContain("GIT_STATE_OK");
			expect(run.stdout).toContain("OMK_STATE_OK");
			expect(existsSync(join(workspaceDir, ".git_moved"))).toBe(false);
			expect(existsSync(join(workspaceDir, ".omk_moved"))).toBe(false);
			expect(existsSync(join(workspaceDir, ".git", "hooks", "pre-commit"))).toBe(false);
			expect(readFileSync(join(workspaceDir, ".git", "config"), "utf8")).toBe("ORIGINAL\n");
		},
	);

	it("never self-binds a symlinked protected ancestor, which would open its out-of-workspace target", () => {
		const outside = join(baseDir, "outside-git");
		mkdirSync(join(outside, "hooks"), { recursive: true });
		writeFileSync(join(outside, "config"), "OUTSIDE\n", "utf8");
		rmSync(join(workspaceDir, ".git"), { recursive: true, force: true });
		symlinkSync(outside, join(workspaceDir, ".git"));
		const policy = createWorkspaceSandboxPolicy(
			workspaceDir,
			"enforce",
			{ [BASH_SANDBOX_PROTECT_PATHS_ENV]: "0" },
			fakeHomeDir,
		);
		const argv = buildBubblewrapArgv({
			argv: ["/bin/true"],
			cwd: workspaceDir,
			env: {},
			filesystem: policy.filesystem,
			network: policy.network,
		});
		const writableBinds = argv.flatMap((arg, index) => (arg === "--bind" ? [argv[index + 1]] : []));
		expect(writableBinds).not.toContain(join(workspaceDir, ".git"));
	});
});
