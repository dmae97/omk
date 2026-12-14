/**
 * Narrow 3-Hotpath Rust Native Capability Bridge (Spec 122 D1).
 *
 * Keeps control plane, SDK, and TUI in TypeScript while isolating three
 * latency/security hotpaths for native Rust delegation with zero-regression
 * Node fallbacks:
 *   1. OS sandbox launcher (`omk-execution-host`)
 *   2. Native file search / indexer (`rg` / `fd` / native probe)
 *   3. Deterministic SHA-256 lock-file and diff-line engine
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";

export type RustHotpathKind = "sandbox_launcher" | "file_indexer" | "lock_diff_engine";

export interface RustHotpathStatus {
	readonly kind: RustHotpathKind;
	readonly backend: "rust" | "native_cli" | "node_fallback";
	readonly available: boolean;
	readonly binaryPath?: string;
	readonly detail: string;
}

export interface RustHotpathInventory {
	readonly platform: NodeJS.Platform;
	readonly hotpaths: readonly RustHotpathStatus[];
}

export interface LockDigestSnapshot {
	readonly engine: "node_fallback";
	readonly entries: Readonly<Record<string, string>>;
	readonly manifestSha256: string;
}

function commandExists(cmd: string): string | undefined {
	try {
		const out = execFileSync(process.platform === "win32" ? "where" : "which", [cmd], {
			encoding: "utf8",
			timeout: 1_500,
			stdio: ["ignore", "pipe", "ignore"],
		})
			.trim()
			.split(/\r?\n/)[0];
		return out && existsSync(out) ? out : undefined;
	} catch {
		return undefined;
	}
}

export function probeRustHotpaths(env: NodeJS.ProcessEnv = process.env): RustHotpathInventory {
	const execHostPath = env.OMK_RUST_EXECUTION_HOST?.trim();
	const hasExecHost = Boolean(execHostPath && existsSync(execHostPath));
	const sandboxLauncher: RustHotpathStatus = hasExecHost
		? {
				kind: "sandbox_launcher",
				backend: "rust",
				available: true,
				binaryPath: execHostPath,
				detail: "omk-execution-host binary configured",
			}
		: {
				kind: "sandbox_launcher",
				backend: "node_fallback",
				available: true,
				detail: "Node sandbox policy launcher (bwrap/sandbox-exec)",
			};

	const rgPath = commandExists("rg");
	const fileIndexer: RustHotpathStatus = rgPath
		? {
				kind: "file_indexer",
				backend: "native_cli",
				available: true,
				binaryPath: rgPath,
				detail: "ripgrep native search hotpath active",
			}
		: {
				kind: "file_indexer",
				backend: "node_fallback",
				available: true,
				detail: "Node fs search fallback",
			};

	const lockDiffEngine: RustHotpathStatus = {
		kind: "lock_diff_engine",
		backend: "node_fallback",
		available: true,
		detail: "deterministic SHA-256 lock and diff engine (K0-compatible)",
	};

	return {
		platform: process.platform,
		hotpaths: [sandboxLauncher, fileIndexer, lockDiffEngine],
	};
}

export function computeDeterministicLockSnapshot(cwd: string, relPaths: readonly string[]): LockDigestSnapshot {
	const sorted = [...new Set(relPaths)].sort();
	const entries: Record<string, string> = {};
	const hashLines: string[] = [];

	for (const rel of sorted) {
		const full = resolve(cwd, rel);
		const stat = lstatSync(full, { throwIfNoEntry: false });
		let state: string;
		if (!stat) {
			state = "missing";
		} else if (stat.isSymbolicLink()) {
			state = `symlink:${createHash("sha256").update(readlinkSync(full)).digest("hex")}`;
		} else if (stat.isFile()) {
			state = `sha256:${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
		} else {
			state = `other:${stat.mode}`;
		}
		entries[rel] = state;
		hashLines.push(`${rel}=${state}`);
	}

	const manifestSha256 = createHash("sha256").update(hashLines.join("\n")).digest("hex");
	return { engine: "node_fallback", entries, manifestSha256 };
}

export function diffLockSnapshots(before: LockDigestSnapshot, after: LockDigestSnapshot): readonly string[] {
	const changed: string[] = [];
	const keys = new Set([...Object.keys(before.entries), ...Object.keys(after.entries)]);
	for (const key of [...keys].sort()) {
		if (before.entries[key] !== after.entries[key]) changed.push(key);
	}
	return changed;
}
