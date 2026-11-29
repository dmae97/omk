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
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";

/** Relative path to the SHA-256 of its bytes, or `missing`. */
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

function digestOf(path: string): string {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return "missing";
	}
}

/** Resolve and hash the locked files now. Throws when a path escapes the workspace or git cannot list a directory. */
export function snapshotLockedPaths(cwd: string, explicit: readonly string[], lockTests: boolean): LockedPathSnapshot {
	const files = new Set<string>();
	const pathspecs: string[] = lockTests ? [...LOCK_TESTS_PATHSPECS] : [];
	for (const path of explicit) {
		const rel = relativeInside(path);
		if (isDirectory(join(cwd, rel))) pathspecs.push(`:(literal)${rel}`);
		else files.add(rel);
	}
	if (pathspecs.length > 0) {
		let listed: string[];
		try {
			listed = gitListFiles(cwd, pathspecs);
		} catch (error) {
			throw new Error(`could not list locked paths with git: ${error instanceof Error ? error.message : error}`);
		}
		for (const path of listed) files.add(path);
	}
	if (files.size > GOAL_LOCK_MAX_FILES) {
		throw new Error(`too many locked files (${files.size} > ${GOAL_LOCK_MAX_FILES}); lock narrower paths`);
	}
	return new Map([...files].sort().map((rel) => [rel, digestOf(join(cwd, rel))]));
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
	const changed: string[] = [];
	for (const [rel, digest] of snapshot) if (digestOf(join(cwd, rel)) !== digest) changed.push(rel);
	if (changed.length === 0) return undefined;
	const shown = changed.slice(0, MAX_REPORTED_PATHS).join(", ");
	const more = changed.length > MAX_REPORTED_PATHS ? ` (+${changed.length - MAX_REPORTED_PATHS} more)` : "";
	return `locked paths changed: ${shown}${more}`;
}
