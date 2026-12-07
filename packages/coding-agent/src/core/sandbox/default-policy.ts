/**
 * Default bash sandbox policy wiring (default-on enforcement, explicit opt-out).
 *
 * Two live modes:
 * - `audit`   — preflight only, spawn stays unwrapped; every decision is eligible
 *   for replay-ledger recording by the session (tamper-evident audit trail).
 * - `enforce` — wraps the spawn with the real OS backend (macOS seatbelt /
 *   Linux bubblewrap) and fails closed when no backend is available.
 */
import { existsSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { BashSandboxPreflight } from "../tools/bash.ts";
import type { SandboxBackendStatus, SandboxMode, SandboxPolicy } from "./policy.ts";

export const BASH_SANDBOX_PROTECT_PATHS_ENV = "OMK_BASH_SANDBOX_PROTECT_PATHS";
const PROTECTED_WORKSPACE_DIRS = [".git", ".omk"] as const;
const SENSITIVE_HOME_DIRS = [".ssh", ".aws", ".gnupg", ".kube", ".docker"] as const;

export type BashSandboxMode = SandboxMode;

const OFF_VALUES = new Set(["0", "off", "false", "disable", "disabled", "none"]);

/**
 * Resolve the bash sandbox mode. Enforcement is the fail-safe default, including
 * for unknown values. `audit` and `off` are explicit compatibility escape hatches.
 */
export function resolveBashSandboxMode(env?: Record<string, string | undefined>): SandboxMode {
	const source: Record<string, string | undefined> = env ?? process.env;
	const raw = (source.OMK_BASH_SANDBOX ?? "").trim().toLowerCase();
	if (OFF_VALUES.has(raw)) return "off";
	if (raw === "audit") return "audit";
	return "enforce";
}

function pathsOverlap(a: string, b: string): boolean {
	const ra = resolve(a);
	const rb = resolve(b);
	if (ra === rb) return true;
	const relAB = relative(ra, rb);
	if (relAB !== "" && !relAB.startsWith("..") && !isAbsolute(relAB)) return true;
	const relBA = relative(rb, ra);
	return relBA !== "" && !relBA.startsWith("..") && !isAbsolute(relBA);
}

/**
 * Workspace-write policy for the session bash runtime. Outbound network access
 * is disabled; writes are limited to the workspace and the OS temp directory.
 */
const PROTECTED_WORKSPACE_CONTROL_PATHS = [
	[".git", "hooks"],
	[".git", "config"],
	[".omk", "settings.json"],
] as const;

function protectedWorkspaceWritePaths(root: string): readonly string[] {
	return PROTECTED_WORKSPACE_CONTROL_PATHS.map((segments) => join(root, ...segments)).filter((target) =>
		existsSync(target),
	);
}

/**
 * Opt-in protected paths (`OMK_BASH_SANDBOX_PROTECT_PATHS=1`):
 * keeps full `.git` and `.omk` directories inside `root` read-only (`denyWrite`)
 * and hides non-overlapping sensitive credential directories under `homeDir` (`readDeny`).
 */
export function resolveProtectedSandboxPaths(
	root: string,
	env: Record<string, string | undefined> = process.env,
	homeDir: string = homedir(),
): { readonly denyWrite: readonly string[]; readonly readDeny: readonly string[] } {
	if (env[BASH_SANDBOX_PROTECT_PATHS_ENV]?.trim() !== "1") {
		return { denyWrite: [], readDeny: [] };
	}
	const denyWrite: string[] = [];
	for (const name of PROTECTED_WORKSPACE_DIRS) {
		const candidate = join(root, name);
		if (existsSync(candidate)) denyWrite.push(candidate);
	}
	const readDeny: string[] = [];
	if (homeDir) {
		for (const name of SENSITIVE_HOME_DIRS) {
			const candidate = join(homeDir, name);
			try {
				if (statSync(candidate).isDirectory() && !pathsOverlap(candidate, root)) {
					readDeny.push(candidate);
				}
			} catch {
				// Absent directory does not need mounting.
			}
		}
	}
	return { denyWrite, readDeny };
}

export function createWorkspaceSandboxPolicy(
	root: string,
	mode: Exclude<SandboxMode, "off">,
	env: Record<string, string | undefined> = process.env,
	homeDir: string = homedir(),
): SandboxPolicy {
	const protectedPaths = resolveProtectedSandboxPaths(root, env, homeDir);
	const denyWrite =
		protectedPaths.denyWrite.length > 0 ? protectedPaths.denyWrite : protectedWorkspaceWritePaths(root);
	return {
		mode,
		profile: "workspace-write",
		filesystem: {
			root,
			readAllow: [root],
			readDeny: protectedPaths.readDeny,
			writeAllow: [root],
			denyWrite,
			tempWrite: [tmpdir()],
			followSymlinks: false,
		},
		network: {
			mode: "none",
			allowedDomains: [],
			deniedDomains: [],
			allowUnixSockets: [],
			allowBrowser: false,
		},
		process: {
			allowExec: true,
			allowShell: true,
			allowPrivilege: false,
		},
	};
}

/**
 * The preflight every default local shell spawn under `root` uses; `undefined`
 * when the mode is `off`. `enforce` keeps the detected backend, so a missing
 * one fails closed; `audit` reports none, so the spawn stays unwrapped.
 */
export function createDefaultBashSandboxPreflight(
	root: string,
	mode: SandboxMode,
	detected: SandboxBackendStatus,
): (BashSandboxPreflight & { readonly backend: SandboxBackendStatus }) | undefined {
	if (mode === "off") return undefined;
	const backend: SandboxBackendStatus =
		mode === "enforce"
			? detected
			: { platform: detected.platform, backendAvailable: false, domainAllowlistAvailable: false };
	return { policy: createWorkspaceSandboxPolicy(root, mode), backend };
}
