/**
 * Locked paths of a goal acceptance check (`/goal verify --lock`, `--lock-tests`).
 *
 * The snapshot is taken when the user approves the check and lives only in the
 * process-scoped contract, so the agent cannot rewrite it. A check that passes
 * after a locked file changed is refused: exit code 0 from a weakened test is
 * not acceptance.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync, type Stats, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";

/** Relative path to its state (see `pathState`): a SHA-256, `missing`, `symlink:<target>` or `special`. */
export type LockedPathSnapshot = ReadonlyMap<string, string>;

export const GOAL_LOCK_MAX_FILES = 10_000;
const MAX_REPORTED_PATHS = 5;

/** Tracked and untracked (not ignored) files `--lock-tests` locks. */
export const LOCK_TESTS_PATHSPECS: readonly string[] = [
	":(glob)**/test/**",
	":(glob)**/tests/**",
	":(glob)**/__tests__/**",
	":(glob)**/*.test.*",
	":(glob)**/*.spec.*",
	":(glob)**/test_*.py",
	":(glob)**/*_test.go",
	"package.json",
];

function relativeInside(path: string): string {
	if (path.includes("\0") || path.includes("\\") || /^[A-Za-z]:/.test(path)) {
		throw new Error(`--lock path must be inside the workspace: ${path}`);
	}
	const rel = normalize(path).split(sep).join("/").replace(/\/+$/, "");
	if (rel === "" || rel === "." || isAbsolute(rel) || rel === ".." || rel.startsWith("../")) {
		throw new Error(`--lock path must be inside the workspace: ${path}`);
	}
	return rel;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function gitListFiles(cwd: string, pathspecs: readonly string[]): string[] {
	const out = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspecs],
		{ cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
	);
	return out.split("\0").filter((path) => path.length > 0);
}

function errorCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" ? code : "unknown";
}

/** True when `path`'s nearest existing ancestor resolves inside `root`, so reading `path` stays in the workspace. */
function parentInside(root: string, path: string): boolean {
	let current = dirname(path);
	while (true) {
		try {
			const resolved = realpathSync.native(current);
			return resolved === root || resolved.startsWith(`${root}${sep}`);
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return false;
			const parent = dirname(current);
			if (parent === current) return false;
			current = parent;
		}
	}
}

/**
 * The state of one locked path without following links: the SHA-256 of a regular
 * file, `missing`, `symlink:<target>`, `special` (FIFO, socket, device, directory),
 * or `unsafe:<reason>` when it resolves outside the workspace or cannot be read.
 */
function pathState(root: string, rel: string): string {
	const path = join(root, rel);
	if (!parentInside(root, path)) return "unsafe:outside";
	let stats: Stats;
	try {
		stats = lstatSync(path);
	} catch (error) {
		const code = errorCode(error);
		return code === "ENOENT" || code === "ENOTDIR" ? "missing" : `unsafe:${code}`;
	}
	if (stats.isSymbolicLink()) return `symlink:${readlinkSync(path)}`;
	if (!stats.isFile()) return "special";
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch (error) {
		return `unsafe:${errorCode(error)}`;
	}
}

/** Resolve and hash the locked files now. Throws when a path escapes the workspace or cannot be read. */
export function snapshotLockedPaths(cwd: string, explicit: readonly string[], lockTests: boolean): LockedPathSnapshot {
	const root = realpathSync.native(cwd);
	const files = new Set<string>();
	const pathspecs: string[] = lockTests ? [...LOCK_TESTS_PATHSPECS] : [];
	for (const path of explicit) {
		const rel = relativeInside(path);
		const state = pathState(root, rel);
		if (state === "unsafe:outside") throw new Error(`--lock path resolves outside the workspace: ${path}`);
		if (state.startsWith("unsafe:")) throw new Error(`cannot read --lock path ${path} (${state.slice(7)})`);
		if (state === "special" && isDirectory(join(root, rel))) pathspecs.push(`:(literal)${rel}`);
		else files.add(rel);
	}
	if (pathspecs.length > 0) {
		let listed: string[];
		try {
			listed = gitListFiles(root, pathspecs);
		} catch (error) {
			throw new Error(`could not list locked paths with git: ${error instanceof Error ? error.message : error}`);
		}
		for (const path of listed) files.add(path);
	}
	if (files.size > GOAL_LOCK_MAX_FILES) {
		throw new Error(`too many locked files (${files.size} > ${GOAL_LOCK_MAX_FILES}); lock narrower paths`);
	}
	const snapshot = new Map([...files].sort().map((rel) => [rel, pathState(root, rel)]));
	for (const [rel, state] of snapshot) {
		if (state.startsWith("unsafe:")) throw new Error(`cannot read locked path ${rel} (${state.slice(7)})`);
	}
	return snapshot;
}

/** The approved check's digest; without locks it is the SHA-256 of the command alone, as before locks existed. */
export function checkContractDigest(command: string, locked: LockedPathSnapshot | undefined): string {
	const lockDigest = lockSnapshotDigest(locked);
	return createHash("sha256")
		.update(lockDigest === "" ? command : `${command}\0${lockDigest}`)
		.digest("hex");
}

/** One digest of the whole snapshot, so a different lock set is a different check contract. */
export function lockSnapshotDigest(snapshot: LockedPathSnapshot | undefined): string {
	if (snapshot === undefined || snapshot.size === 0) return "";
	const hash = createHash("sha256");
	for (const [path, digest] of snapshot) hash.update(`${path}\0${digest}\n`);
	return hash.digest("hex");
}

/** `locked paths changed: ...` when any locked file differs from its snapshot, else `undefined`. */
export function lockedPathViolation(cwd: string, snapshot: LockedPathSnapshot | undefined): string | undefined {
	if (snapshot === undefined) return undefined;
	let root: string | undefined;
	try {
		root = realpathSync.native(cwd);
	} catch {
		// The workspace itself is gone, so no locked path can still match.
	}
	const changed: string[] = [];
	for (const [rel, state] of snapshot) if (root === undefined || pathState(root, rel) !== state) changed.push(rel);
	if (changed.length === 0) return undefined;
	const shown = changed.slice(0, MAX_REPORTED_PATHS).join(", ");
	const more = changed.length > MAX_REPORTED_PATHS ? ` (+${changed.length - MAX_REPORTED_PATHS} more)` : "";
	return `locked paths changed: ${shown}${more}`;
}
