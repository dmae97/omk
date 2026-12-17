import { execSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import {
	type BubblewrapFunctionalProbe,
	explainLinuxSandboxFailure,
	type LinuxSandboxHost,
	probeBubblewrap,
	readLinuxSandboxHost,
	userNamespacesEnabledFromProc,
} from "./linux-probe.ts";
import type { NetworkMode, SandboxBackendStatus, SandboxDecision, SandboxPolicy } from "./policy.ts";
import { decideSandboxFallback } from "./policy.ts";

export type SandboxBackendType = "unsupported" | "seatbelt" | "bubblewrap";

export type SandboxBackendProbe =
	| { readonly platform: "macos"; readonly seatbeltAvailable: boolean }
	| {
			readonly platform: "linux";
			readonly bubblewrapAvailable: boolean;
			readonly userNamespacesEnabled: boolean;
			/** Real bwrap start with production namespace flags; absent when static checks already failed. */
			readonly functional?: BubblewrapFunctionalProbe;
			readonly host?: LinuxSandboxHost;
	  }
	| { readonly platform: "unsupported"; readonly hostPlatform: string };

export interface SandboxInvocation {
	readonly argv: readonly string[];
	readonly cwd: string;
	readonly env: Record<string, string>;
	readonly filesystem: {
		readonly root: string;
		readonly readAllow: readonly string[];
		readonly readDeny?: readonly string[];
		readonly writeAllow: readonly string[];
		readonly tempWrite: readonly string[];
		readonly denyWrite: readonly string[];
	};
	readonly network: {
		readonly mode: NetworkMode;
		readonly allowedDomains?: readonly string[];
		readonly deniedDomains?: readonly string[];
	};
}

function commandExists(command: string): boolean {
	try {
		execSync(`command -v ${command}`, { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function assertNever(value: never): never {
	throw new Error(`Unexpected sandbox backend probe: ${JSON.stringify(value)}`);
}

export function classifySandboxBackendProbe(probe: SandboxBackendProbe): SandboxBackendStatus {
	switch (probe.platform) {
		case "macos":
			return {
				platform: "macos",
				backendAvailable: probe.seatbeltAvailable,
				domainAllowlistAvailable: probe.seatbeltAvailable,
				...(probe.seatbeltAvailable ? {} : { unavailableReason: "sandbox-exec is not installed or unavailable." }),
			};
		case "linux": {
			// A probe result outranks the static /proc facts: setuid bwrap runs with unprivileged userns off.
			const backendAvailable =
				probe.bubblewrapAvailable && (probe.functional ? probe.functional.ok : probe.userNamespacesEnabled);
			return {
				platform: "linux",
				backendAvailable,
				domainAllowlistAvailable: false,
				...(backendAvailable ? {} : { unavailableReason: explainLinuxSandboxFailure(probe) }),
			};
		}
		case "unsupported":
			return {
				platform: "unsupported",
				backendAvailable: false,
				unavailableReason:
					probe.hostPlatform === "win32"
						? "No supported sandbox backend exists for win32. Fix: run OMK inside WSL2, or restart with OMK_BASH_SANDBOX=audit to run unsandboxed with an audit trail."
						: `No supported sandbox backend exists for ${probe.hostPlatform}.`,
			};
		default:
			return assertNever(probe);
	}
}

export function detectSandboxBackend(): SandboxBackendStatus {
	if (process.platform === "darwin") {
		return classifySandboxBackendProbe({
			platform: "macos",
			seatbeltAvailable: commandExists("sandbox-exec"),
		});
	}
	if (process.platform === "linux") {
		const bubblewrapAvailable = commandExists("bwrap");
		const userNamespacesEnabled = userNamespacesEnabledFromProc();
		const functional = bubblewrapAvailable ? probeBubblewrap() : undefined;
		const healthy = functional?.ok ?? false;
		return classifySandboxBackendProbe({
			platform: "linux",
			bubblewrapAvailable,
			userNamespacesEnabled,
			...(functional ? { functional } : {}),
			...(healthy ? {} : { host: readLinuxSandboxHost() }),
		});
	}
	return classifySandboxBackendProbe({ platform: "unsupported", hostPlatform: process.platform });
}

function seatbeltLiteral(value: string): string {
	return JSON.stringify(value);
}

function seatbeltProfile(invocation: SandboxInvocation): string {
	const lines: string[] = ["(version 1)", "(debug deny)", "(allow default)"];
	const writablePaths = [...new Set([...invocation.filesystem.writeAllow, ...invocation.filesystem.tempWrite])];

	if (writablePaths.length === 0) {
		lines.push("(deny file-write*)");
	} else {
		lines.push("(deny file-write*");
		for (const path of writablePaths) {
			lines.push(`  (require-not (subpath ${seatbeltLiteral(path)}))`);
		}
		lines.push('  (require-not (literal "/dev/null"))');
		lines.push('  (require-not (literal "/dev/tty"))');
		lines.push(")");
	}
	for (const path of invocation.filesystem.denyWrite) {
		lines.push(`(deny file-write* (subpath ${seatbeltLiteral(path)}))`);
	}
	for (const path of invocation.filesystem.readDeny ?? []) {
		lines.push(`(deny file-read* (subpath ${seatbeltLiteral(path)}))`);
	}

	if (invocation.network.mode === "none") {
		lines.push("(deny network*)");
	} else if (invocation.network.mode === "domain-allowlist" && invocation.network.allowedDomains) {
		lines.push("(deny network*)");
		for (const domain of invocation.network.allowedDomains) {
			lines.push(`(allow network-outbound (remote ${seatbeltLiteral(domain)}))`);
		}
	} else if (invocation.network.mode === "loopback") {
		lines.push("(deny network*)");
		lines.push('(allow network-outbound (remote "localhost"))');
		lines.push('(allow network-outbound (remote "127.0.0.1"))');
	}

	return lines.join("\n");
}

export function buildSeatbeltArgv(invocation: SandboxInvocation): readonly string[] {
	return ["sandbox-exec", "-p", seatbeltProfile(invocation), ...invocation.argv];
}

function protectedAncestorsWithinRoot(root: string, protectedPaths: readonly string[]): string[] {
	const ancestors = new Set<string>();
	for (const protectedPath of protectedPaths) {
		const rel = relative(root, protectedPath);
		if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
		const segments = rel.split(sep);
		for (let depth = 1; depth < segments.length; depth++) {
			const ancestor = join(root, ...segments.slice(0, depth));
			// Only pin a real directory: a self-bind follows symlinks and would open the target.
			if (!isRealDirectory(ancestor)) break;
			ancestors.add(ancestor);
		}
	}
	return [...ancestors].sort((a, b) => a.split(sep).length - b.split(sep).length || a.localeCompare(b));
}

function isRealDirectory(path: string): boolean {
	try {
		return lstatSync(path).isDirectory();
	} catch {
		return false;
	}
}

export function buildBubblewrapArgv(invocation: SandboxInvocation): readonly string[] {
	const argv: string[] = [
		"bwrap",
		"--die-with-parent",
		"--new-session",
		"--unshare-all",
		"--ro-bind",
		"/",
		"/",
		"--proc",
		"/proc",
		"--dev",
		"/dev",
	];

	for (const path of invocation.filesystem.readAllow) {
		if (path !== "/" && path !== invocation.filesystem.root) {
			argv.push("--ro-bind", path, path);
		}
	}
	for (const path of invocation.filesystem.tempWrite) {
		argv.push("--bind", path, path);
	}
	argv.push("--bind", invocation.filesystem.root, invocation.filesystem.root);
	for (const path of invocation.filesystem.writeAllow) {
		if (path !== invocation.filesystem.root) {
			argv.push("--bind", path, path);
		}
	}
	// A read-only bind protects only the inode it covers. Self-bind every workspace ancestor of a
	// protected path so it becomes a mount point: renaming it away then fails with EBUSY instead of
	// leaving a fresh writable copy (for example a new .git/hooks) in its place.
	for (const path of protectedAncestorsWithinRoot(invocation.filesystem.root, invocation.filesystem.denyWrite)) {
		argv.push("--bind", path, path);
	}
	for (const path of invocation.filesystem.denyWrite) {
		argv.push("--ro-bind", path, path);
	}
	for (const path of invocation.filesystem.readDeny ?? []) {
		argv.push("--tmpfs", path);
	}

	if (invocation.network.mode === "none") {
		argv.push("--unshare-net");
	} else {
		argv.push("--share-net");
	}

	argv.push("--chdir", invocation.cwd);
	argv.push("--clearenv");
	for (const [key, value] of Object.entries(invocation.env)) {
		argv.push("--setenv", key, value);
	}

	argv.push(...invocation.argv);
	return argv;
}

export function buildBackendArgv(backend: SandboxBackendStatus, invocation: SandboxInvocation): readonly string[] {
	if (backend.platform === "macos" && backend.backendAvailable) {
		return buildSeatbeltArgv(invocation);
	}
	if (backend.platform === "linux" && backend.backendAvailable) {
		return buildBubblewrapArgv(invocation);
	}
	throw new Error(`Unsupported or unavailable sandbox backend: ${backend.platform}`);
}

export function strictBackendMissingVerdict(policy: SandboxPolicy, backend: SandboxBackendStatus): SandboxDecision {
	const { allowed, rule, reason } = decideSandboxFallback(policy, backend);
	return { allowed, rule, reason };
}
