import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Fingerprint of everything host git reads to decide what code to run for a workspace:
 * the `.git` entry itself, the gitdir it points to, that gitdir's config/commondir/hooks and
 * the common dir's config/hooks. Path-by-path read-only binds cannot cover all of these (a
 * linked worktree's `.git` is a plain file that can be swapped for a directory), so the
 * sandbox compares this fingerprint before and after each command instead.
 */
export type GitControlSnapshot = ReadonlyMap<string, string>;

const GITDIR_CONTROL_FILES = ["config", "config.worktree", "commondir"] as const;

function sha256(bytes: Buffer | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function errorCode(error: unknown): string {
	return (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
}

function fingerprintFile(path: string): string {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) return `symlink:${readlinkSync(path)}`;
		if (stat.isDirectory()) return "dir";
		if (!stat.isFile()) return "other";
		return `file:${sha256(readFileSync(path))}`;
	} catch (error) {
		return errorCode(error) === "ENOENT" ? "missing" : `error:${errorCode(error)}`;
	}
}

function fingerprintHooks(dir: string): string {
	const kind = fingerprintFile(dir);
	if (kind !== "dir") return kind;
	try {
		const names = readdirSync(dir).sort();
		return `dir:${sha256(names.map((name) => `${name}=${fingerprintFile(join(dir, name))}`).join("\n"))}`;
	} catch (error) {
		return `error:${errorCode(error)}`;
	}
}

function readPointer(path: string, pattern: RegExp): string | undefined {
	try {
		return pattern.exec(readFileSync(path, "utf8"))?.[1]?.trim() || undefined;
	} catch {
		return undefined;
	}
}

function addGitDir(entries: Map<string, string>, label: string, gitDir: string): void {
	entries.set(label, gitDir);
	for (const name of GITDIR_CONTROL_FILES) entries.set(`${label}/${name}`, fingerprintFile(join(gitDir, name)));
	entries.set(`${label}/hooks`, fingerprintHooks(join(gitDir, "hooks")));
}

/** Returns `undefined` when the workspace has no `.git` entry, so there is nothing to protect. */
export function captureGitControlSnapshot(root: string): GitControlSnapshot | undefined {
	const dotGit = join(root, ".git");
	const kind = fingerprintFile(dotGit);
	if (kind === "missing") return undefined;

	const entries = new Map<string, string>([[".git", kind]]);
	let gitDir: string | undefined;
	if (kind === "dir") gitDir = dotGit;
	else if (kind.startsWith("symlink:")) gitDir = resolve(root, kind.slice("symlink:".length));
	else if (kind.startsWith("file:")) {
		const pointer = readPointer(dotGit, /^gitdir:(.*)$/m);
		if (pointer) gitDir = isAbsolute(pointer) ? pointer : resolve(root, pointer);
	}
	if (!gitDir) return entries;

	addGitDir(entries, "gitdir", gitDir);
	const common = readPointer(join(gitDir, "commondir"), /^(.*)$/m);
	if (common) addGitDir(entries, "commondir", isAbsolute(common) ? common : resolve(gitDir, common));
	return entries;
}

/** Keys whose fingerprint differs between two snapshots, sorted. */
export function diffGitControlSnapshots(
	before: GitControlSnapshot | undefined,
	after: GitControlSnapshot | undefined,
): string[] {
	if (!before) return [];
	const keys = new Set([...before.keys(), ...(after?.keys() ?? [])]);
	return [...keys].filter((key) => before.get(key) !== after?.get(key)).sort();
}
