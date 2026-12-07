import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { resolvePath } from "../../utils/paths.ts";
import { isWindowsStylePath, stripWindowsExtendedPrefix } from "../sandbox/policy-paths.ts";

/**
 * Keeps the write and edit tools inside the workspace.
 *
 * A model-chosen path is trusted only after it is resolved the same way the
 * filesystem will resolve it: `..` segments are collapsed and every symlink in
 * the longest existing prefix is followed. A symlink inside the workspace that
 * points outside it therefore counts as outside.
 */
export type WorkspaceWriteDecision = { allowed: true } | { allowed: false; reason: string };

export type WorkspaceWriteGuard = (absolutePath: string) => WorkspaceWriteDecision;

/**
 * Resolve the longest existing prefix through realpath, then re-append the missing tail.
 * A dangling symlink is followed to where a write would actually land.
 */
export function canonicalizeForWrite(path: string, depth = 0): string {
	const absolute = resolve(stripWindowsExtendedPrefix(path));
	try {
		return stripWindowsExtendedPrefix(realpathSync.native(absolute));
	} catch {
		// realpath fails on a dangling symlink, and existsSync follows links, so
		// check the link itself: writing to it creates the file at its target.
		const link = readSymlink(absolute);
		if (link !== undefined) {
			if (depth >= 40) return absolute; // symlink loop: the write will fail anyway
			return canonicalizeForWrite(resolve(dirname(absolute), link), depth + 1);
		}
		const parent = dirname(absolute);
		if (parent === absolute) return absolute;
		return resolve(canonicalizeForWrite(parent, depth), basename(absolute));
	}
}

function readSymlink(path: string): string | undefined {
	try {
		return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
	} catch {
		return undefined;
	}
}

/** `.git/hooks/**` and `.git/config`: both make later git commands run code the agent wrote. */
const GIT_CONTROL_PATH_SENSITIVE = /(?:^|\/)\.git\/(?:hooks(?:\/|$)|config$)/;
const GIT_CONTROL_PATH_INSENSITIVE = /(?:^|\/)\.git\/(?:hooks(?:\/|$)|config$)/i;
const PROTECTED_WORKSPACE_SUBDIRS = [".git", ".omk"] as const;

export function isProtectedGitControlPath(
	canonicalPath: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const forward = stripWindowsExtendedPrefix(canonicalPath).replace(/\\/g, "/").normalize("NFC");
	const caseInsensitive = platform === "win32" || platform === "darwin" || isWindowsStylePath(canonicalPath);
	return (caseInsensitive ? GIT_CONTROL_PATH_INSENSITIVE : GIT_CONTROL_PATH_SENSITIVE).test(forward);
}

function normalizeForContainment(value: string, caseInsensitive: boolean): string {
	const cleaned = stripWindowsExtendedPrefix(value).replace(/\\/g, "/").normalize("NFC");
	const trimmed = /^\/+$/.test(cleaned) || /^[A-Za-z]:\/+$/.test(cleaned) ? cleaned : cleaned.replace(/\/+$/g, "");
	return caseInsensitive ? trimmed.toLowerCase() : trimmed;
}

export function isInsideWorkspacePath(
	root: string,
	candidate: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const caseInsensitive =
		platform === "win32" || platform === "darwin" || isWindowsStylePath(root) || isWindowsStylePath(candidate);
	if (caseInsensitive) {
		const normRoot = normalizeForContainment(root, true);
		const normCandidate = normalizeForContainment(candidate, true);
		if (normCandidate === normRoot) return true;
		const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
		return normCandidate.startsWith(prefix);
	}
	if (candidate === root) return true;
	const rel = relative(root, candidate);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function protectedPathsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OMK_BASH_SANDBOX_PROTECT_PATHS?.trim() === "1";
}

export function createWorkspaceWriteGuard(
	roots: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): WorkspaceWriteGuard {
	const canonicalRoots = [...new Set(roots.filter((root) => root.trim() !== "").map(canonicalizeForWrite))];
	if (canonicalRoots.length === 0) {
		throw new Error("createWorkspaceWriteGuard needs at least one workspace root");
	}
	const protectMeta = protectedPathsEnabled(env);
	return (absolutePath: string) => {
		const candidate = canonicalizeForWrite(absolutePath);
		if (isProtectedGitControlPath(candidate, platform)) {
			return {
				allowed: false,
				reason: `resolves to ${candidate}, a protected git control path (.git/hooks, .git/config). Change git settings with git commands instead.`,
			};
		}
		const matchingRoot = canonicalRoots.find((root) => isInsideWorkspacePath(root, candidate, platform));
		if (matchingRoot) {
			if (protectMeta) {
				for (const sub of PROTECTED_WORKSPACE_SUBDIRS) {
					const protectedDir = canonicalizeForWrite(resolve(matchingRoot, sub));
					if (isInsideWorkspacePath(protectedDir, candidate, platform)) {
						return {
							allowed: false,
							reason: `resolves to ${candidate}, inside protected ${sub} directory while OMK_BASH_SANDBOX_PROTECT_PATHS=1.`,
						};
					}
				}
			}
			return { allowed: true };
		}
		const where = canonicalRoots.length === 1 ? canonicalRoots[0] : canonicalRoots.join(", ");
		return {
			allowed: false,
			reason: `resolves to ${candidate}, outside the workspace (${where}). To allow it, add the directory to fileTools.writeRoots in your global settings.`,
		};
	};
}

/** Throw the tool-facing error when a write lands outside the workspace roots (no-op without roots). */
export function assertWorkspaceWrite(
	roots: readonly string[] | undefined,
	verb: "Write" | "Edit",
	displayPath: string,
	absolutePath: string,
): void {
	if (!roots) return;
	const decision = createWorkspaceWriteGuard(roots)(absolutePath);
	if (!decision.allowed) throw new Error(`${verb} blocked: ${displayPath} ${decision.reason}`);
}

/**
 * Where the write and edit tools may write. Global-only: a cloned repo's project
 * settings must not be able to widen its own write reach.
 */
export interface FileToolsSettings {
	/** Extra directories (absolute or ~) the write/edit tools may write into, besides the session cwd. */
	writeRoots?: string[];
	/** default: false. true turns the workspace boundary off entirely (old behaviour). */
	allowWriteOutsideWorkspace?: boolean;
}

/**
 * Roots for an agent session, or undefined when the user turned the boundary off.
 * Pass global settings only, never merged project settings.
 */
export function resolveWorkspaceWriteRoots(
	globalFileTools: FileToolsSettings | undefined,
	cwd: string,
): string[] | undefined {
	if (globalFileTools?.allowWriteOutsideWorkspace === true) return undefined;
	const extra = Array.isArray(globalFileTools?.writeRoots) ? globalFileTools.writeRoots : [];
	return [
		cwd,
		...extra
			.filter((root): root is string => typeof root === "string" && root.trim() !== "")
			.map((root) => resolvePath(root, cwd, { trim: true })),
	];
}
