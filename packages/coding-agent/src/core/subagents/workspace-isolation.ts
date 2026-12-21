/**
 * Workspace isolation (`inherit` | `share` | `branch`) for native subagents.
 *
 * Uses `execFile("git", ...)` exclusively (zero shell interpolation) and fails
 * closed if `share` or `branch` is requested outside a git repository.
 */

import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SubagentWorkspaceHandle, SubagentWorkspaceMode } from "./types.ts";

const execFileAsync = promisify(execFile);

export type GitCommandRunner = (args: readonly string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;

const defaultGitRunner: GitCommandRunner = async (args, cwd) => {
	const result = await execFileAsync("git", [...args], { cwd, timeout: 30_000, maxBuffer: 1024 * 1024 });
	return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
};

function sanitizeSlug(id: string): string {
	return id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48) || "worker";
}

/**
 * Prepare a workspace for a subagent according to `mode`:
 * - `inherit`: reuse `parentCwd` directly (default for readers/verifiers).
 * - `share`: detached git worktree sharing repo object storage.
 * - `branch`: isolated git worktree checked out on `omk-subagent/<slug>`.
 */
export async function prepareSubagentWorkspace(
	mode: SubagentWorkspaceMode,
	parentCwd: string,
	subagentId: string,
	git: GitCommandRunner = defaultGitRunner,
	baseTmpDir: string = tmpdir(),
): Promise<SubagentWorkspaceHandle> {
	if (mode === "inherit") {
		return { mode: "inherit", cwd: parentCwd, ephemeral: false, parentCwd };
	}

	try {
		await git(["rev-parse", "--show-toplevel"], parentCwd);
	} catch {
		throw new Error(`Workspace mode '${mode}' requires a git repository (not found at ${parentCwd}).`);
	}

	const slug = sanitizeSlug(subagentId);
	const worktreeDir = join(baseTmpDir, `omk-subagent-ws-${slug}`);

	if (mode === "share") {
		await git(["worktree", "add", "--detach", worktreeDir, "HEAD"], parentCwd);
		return { mode: "share", cwd: worktreeDir, ephemeral: true, parentCwd };
	}

	const branchName = `omk-subagent/${slug}`;
	await git(["worktree", "add", "-b", branchName, worktreeDir, "HEAD"], parentCwd);
	return { mode: "branch", cwd: worktreeDir, ephemeral: true, branchName, parentCwd };
}

/** True when removing the worktree would lose files or commits that no other ref holds. */
async function holdsUnsavedWork(handle: SubagentWorkspaceHandle, git: GitCommandRunner): Promise<boolean> {
	if ((await git(["status", "--porcelain"], handle.cwd)).stdout.trim()) return true;
	const ownBranch = handle.branchName ? [`--exclude=${handle.branchName}`] : [];
	const refs = ["--not", ...ownBranch, "--branches", "--remotes", "--tags"];
	return (await git(["rev-list", "--max-count=1", "HEAD", ...refs], handle.cwd)).stdout.trim() !== "";
}

/**
 * Remove an ephemeral worktree and its branch. Returns false and leaves both in place when they
 * hold unsaved work, or when git cannot tell.
 */
export async function cleanupSubagentWorkspace(
	handle: SubagentWorkspaceHandle,
	git: GitCommandRunner = defaultGitRunner,
): Promise<boolean> {
	if (!handle.ephemeral) return true;
	try {
		if (await holdsUnsavedWork(handle, git)) return false;
		await git(["worktree", "remove", handle.cwd], handle.parentCwd);
	} catch {
		return false;
	}
	if (handle.branchName) await git(["branch", "-D", handle.branchName], handle.parentCwd).catch(() => {});
	return true;
}
