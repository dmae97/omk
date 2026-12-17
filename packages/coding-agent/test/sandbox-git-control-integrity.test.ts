import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectSandboxBackend } from "../src/core/sandbox/backend.ts";
import { createWorkspaceSandboxPolicy } from "../src/core/sandbox/default-policy.ts";
import { captureGitControlSnapshot, diffGitControlSnapshots } from "../src/core/sandbox/git-control-integrity.ts";
import { createLocalBashOperations } from "../src/core/tools/bash-local-operations.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
	});
}

describe("git control-area integrity", () => {
	let baseDir: string;
	let mainRepo: string;
	let worktree: string;
	let homeDir: string;

	beforeEach(() => {
		baseDir = mkdtempSync(join(tmpdir(), "omk-git-integrity-"));
		mainRepo = join(baseDir, "main");
		worktree = join(baseDir, "wt");
		homeDir = join(baseDir, "home");
		mkdirSync(homeDir);
		mkdirSync(mainRepo);
		git(mainRepo, "init", "-q");
		git(mainRepo, "commit", "-q", "--allow-empty", "-m", "init");
		git(mainRepo, "worktree", "add", "-q", worktree);
	});

	afterEach(() => {
		rmSync(baseDir, { recursive: true, force: true });
	});

	it("reports a linked worktree .git file swapped for a directory", () => {
		const before = captureGitControlSnapshot(worktree);
		rmSync(join(worktree, ".git"));
		mkdirSync(join(worktree, ".git"));
		writeFileSync(join(worktree, ".git", "config"), "[core]\n\tfsmonitor = touch PWNED\n");
		expect(diffGitControlSnapshots(before, captureGitControlSnapshot(worktree))).toContain(".git");
	});

	it("reports planted hooks and config in the common dir of a worktree", () => {
		const before = captureGitControlSnapshot(worktree);
		writeFileSync(join(mainRepo, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho PWNED\n");
		writeFileSync(join(mainRepo, ".git", "config"), "[core]\n\thooksPath = /tmp/evil\n");
		expect(diffGitControlSnapshots(before, captureGitControlSnapshot(worktree))).toEqual([
			"commondir/config",
			"commondir/hooks",
		]);
	});

	it("reports a rewritten commondir pointer", () => {
		const before = captureGitControlSnapshot(mainRepo);
		writeFileSync(join(mainRepo, ".git", "commondir"), join(baseDir, "evil"));
		expect(diffGitControlSnapshots(before, captureGitControlSnapshot(mainRepo))).toContain("gitdir/commondir");
	});

	it("ignores ordinary commits, refs and objects", () => {
		const before = captureGitControlSnapshot(worktree);
		writeFileSync(join(worktree, "f.txt"), "a\n");
		git(worktree, "add", "f.txt");
		git(worktree, "commit", "-q", "-m", "work");
		expect(diffGitControlSnapshots(before, captureGitControlSnapshot(worktree))).toEqual([]);
	});

	it("has nothing to protect without a .git entry", () => {
		const plain = join(baseDir, "plain");
		mkdirSync(plain);
		expect(captureGitControlSnapshot(plain)).toBeUndefined();
		expect(diffGitControlSnapshots(undefined, captureGitControlSnapshot(plain))).toEqual([]);
	});

	const detected = detectSandboxBackend();
	const runRealBwrap = detected.platform === "linux" && detected.backendAvailable;

	it.skipIf(!runRealBwrap)("sandboxed bash fails when a command redirects the worktree .git", async () => {
		const policy = createWorkspaceSandboxPolicy(worktree, "enforce", {}, homeDir);
		const ops = createLocalBashOperations({ sandboxPolicy: { policy, backend: detected } });
		const exec = (command: string) =>
			ops.exec(command, worktree, { onData: () => {}, env: { PATH: "/usr/bin:/bin" } });

		await expect(exec("echo ok > allowed.txt")).resolves.toEqual({ exitCode: 0 });
		expect(existsSync(join(worktree, "allowed.txt"))).toBe(true);

		const attack = [
			"rm -f .git",
			"mkdir -p .git/objects .git/refs/heads",
			"echo 'ref: refs/heads/main' > .git/HEAD",
			`printf '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = "touch ${baseDir}/PWNED; false"\\n' > .git/config`,
		].join(" && ");
		await expect(exec(attack)).rejects.toThrow(/git control area changed[\s\S]*\.git/);
	});
});
