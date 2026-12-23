import { execFileSync } from "node:child_process";

/** Large enough for any source file or file list the audit reads; git's default of 1 MiB is not. */
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Run git in `cwd` and return its stdout. Throws when git fails, times out or overflows. */
export function gitOutput(cwd: string, args: readonly string[]): string {
	return execFileSync("git", [...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
		maxBuffer: MAX_GIT_OUTPUT_BYTES,
	});
}

/** Fields of a `-z` listing, where names are never quoted or split at newlines. */
export function gitFields(cwd: string, args: readonly string[]): string[] {
	const fields = gitOutput(cwd, args).split("\0");
	if (fields.pop() !== "") throw new Error(`git ${args[0]} output is truncated`);
	return fields;
}

export interface GitChange {
	/** `git diff --name-status` letter: A, C, D, M, R, T, U, X or B. */
	readonly status: string;
	/** Path at HEAD; differs from `path` only for renames and copies. */
	readonly from: string;
	/** Path in the work tree. Both paths are relative to the repository root. */
	readonly path: string;
}

export interface GitChanges {
	/** Absolute path of the repository root. */
	readonly top: string;
	/** The starting directory relative to `top`, with a trailing slash; empty at the root. */
	readonly prefix: string;
	readonly changes: readonly GitChange[];
}

/** Whether HEAD has a commit. A repository without any commit has none; a HEAD without one otherwise is an error. */
function hasHeadCommit(top: string): boolean {
	try {
		gitOutput(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		return true;
	} catch (error) {
		if (gitOutput(top, ["rev-list", "--max-count=1", "--all"]).trim()) throw error;
		return false;
	}
}

/**
 * Tracked changes of the work tree against HEAD, staged or not, for the repository holding `cwd`.
 * In a repository without commits every tracked file is an addition. Throws when git cannot tell.
 */
export function readHeadChanges(cwd: string): GitChanges {
	const top = gitOutput(cwd, ["rev-parse", "--show-toplevel"]).replace(/\n$/, "");
	const prefix = gitOutput(cwd, ["rev-parse", "--show-prefix"]).replace(/\n$/, "");
	if (!hasHeadCommit(top)) {
		const added = gitFields(top, ["ls-files", "--cached", "-z"]).map((path) => ({ status: "A", from: path, path }));
		return { top, prefix, changes: added };
	}
	const fields = gitFields(top, ["diff", "--name-status", "-z", "-M", "--no-relative", "HEAD"]);
	const changes: GitChange[] = [];
	for (let index = 0; index < fields.length; ) {
		const status = fields[index++]!;
		if (!/^(?:[ADMTUXB]|[RC]\d*)$/.test(status)) throw new Error("git diff returned an unknown status");
		const from = fields[index++];
		const path = status.startsWith("R") || status.startsWith("C") ? fields[index++] : from;
		if (!from || !path) throw new Error("git diff output is truncated");
		changes.push({ status: status.charAt(0), from, path });
	}
	return { top, prefix, changes };
}
