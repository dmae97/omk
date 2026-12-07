import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { detectSandboxBackend } from "./backend.ts";
import type { SandboxBackendStatus, SandboxPolicy } from "./policy.ts";

/**
 * macOS Seatbelt (`sandbox-exec`) functional probe, canonical path expansion,
 * and SBPL profile hardening.
 *
 * Mirrors `linux-probe.ts`: avoids spawning a login shell for binary discovery,
 * verifies `sandbox-exec` can apply a profile (nested macOS sandboxes fail with
 * EPERM), expands macOS `/var` <-> `/private/var`, `/tmp` <-> `/private/tmp`,
 * `/etc` <-> `/private/etc` kernel aliases, and upgrades SBPL device/loopback rules.
 */

export interface MacosSandboxFunctionalProbe {
	readonly ok: boolean;
	readonly detail: string;
}

export interface MacosProbeRunResult {
	readonly status: number | null;
	readonly stderr?: string | null;
	readonly error?: Error;
}

export type MacosProbeRunner = (command: string, args: readonly string[]) => MacosProbeRunResult;

export const SEATBELT_DEFAULT_BINARY = "/usr/bin/sandbox-exec";
export const SEATBELT_PROBE_ARGS: readonly string[] = ["-p", "(version 1)(allow default)", "/usr/bin/true"];

const PROBE_TIMEOUT_MS = 3_000;
const MACOS_PRIVATE_ROOTS: readonly string[] = ["/var", "/tmp", "/etc"];
const MACOS_EXTRA_DEVICES: readonly string[] = ["/dev/zero", "/dev/random", "/dev/urandom", "/dev/dtracehelper"];

function defaultRunner(command: string, args: readonly string[]): MacosProbeRunResult {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		timeout: PROBE_TIMEOUT_MS,
		stdio: ["ignore", "ignore", "pipe"],
	});
	return { status: result.status, stderr: result.stderr, error: result.error };
}

/** Locate `sandbox-exec` directly without spawning a shell (`command -v`). */
export function findSeatbeltBinary(
	fileExists: (path: string) => boolean = existsSync,
	pathEnv: string | undefined = process.env.PATH,
): string | undefined {
	if (fileExists(SEATBELT_DEFAULT_BINARY)) return SEATBELT_DEFAULT_BINARY;
	for (const dir of (pathEnv ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "sandbox-exec");
		if (fileExists(candidate)) return candidate;
	}
	return undefined;
}

/** Verify `sandbox-exec` can actually apply a Seatbelt profile on this macOS host. */
export function probeSeatbelt(
	runner: MacosProbeRunner = defaultRunner,
	binaryPath: string = SEATBELT_DEFAULT_BINARY,
): MacosSandboxFunctionalProbe {
	const result = runner(binaryPath, SEATBELT_PROBE_ARGS);
	if (result.error) return { ok: false, detail: result.error.message.trim() || String(result.error) };
	if (result.status === 0) return { ok: true, detail: "" };
	const stderr = (result.stderr ?? "").trim().replace(/\s+/g, " ");
	return { ok: false, detail: stderr || `sandbox-exec exited with status ${String(result.status)}` };
}

export function explainMacosSandboxFailure(probe: {
	readonly seatbeltAvailable: boolean;
	readonly functional?: MacosSandboxFunctionalProbe;
}): string {
	if (!probe.seatbeltAvailable) {
		return "sandbox-exec is not installed or unavailable. Fix: verify /usr/bin/sandbox-exec is accessible, or restart with OMK_BASH_SANDBOX=audit to run unsandboxed with an audit trail.";
	}
	const detail = probe.functional?.detail;
	const summary = detail
		? `sandbox-exec failed its startup probe (${detail}).`
		: "sandbox-exec failed its startup probe.";
	return `${summary} Nested macOS sandboxes cannot apply a second Seatbelt profile. Fix: run outside the outer sandbox, or restart with OMK_BASH_SANDBOX=audit to run unsandboxed with an audit trail.`;
}

export function classifyMacosSandboxProbe(probe: {
	readonly seatbeltAvailable: boolean;
	readonly functional?: MacosSandboxFunctionalProbe;
}): SandboxBackendStatus {
	const backendAvailable = probe.seatbeltAvailable && (probe.functional ? probe.functional.ok : true);
	return {
		platform: "macos",
		backendAvailable,
		domainAllowlistAvailable: backendAvailable,
		...(backendAvailable ? {} : { unavailableReason: explainMacosSandboxFailure(probe) }),
	};
}

/**
 * Platform sandbox detection that uses the zero-shell functional Seatbelt probe on macOS
 * and delegates to `detectSandboxBackend()` on Linux and other platforms.
 */
export function detectPlatformSandboxBackend(
	platform: NodeJS.Platform = process.platform,
	deps?: {
		readonly findBinary?: () => string | undefined;
		readonly probe?: (binaryPath: string) => MacosSandboxFunctionalProbe;
	},
): SandboxBackendStatus {
	if (platform === "darwin") {
		const binary = deps?.findBinary ? deps.findBinary() : findSeatbeltBinary();
		const seatbeltAvailable = binary !== undefined;
		const functional = binary ? (deps?.probe ? deps.probe(binary) : probeSeatbelt(undefined, binary)) : undefined;
		return classifyMacosSandboxProbe({ seatbeltAvailable, ...(functional ? { functional } : {}) });
	}
	return detectSandboxBackend();
}

function macosPrivateAlias(value: string): string | undefined {
	for (const root of MACOS_PRIVATE_ROOTS) {
		if (value === root || value.startsWith(`${root}/`)) {
			return `/private${value}`;
		}
		const privateRoot = `/private${root}`;
		if (value === privateRoot || value.startsWith(`${privateRoot}/`)) {
			return value.slice("/private".length);
		}
	}
	return undefined;
}

/**
 * Seatbelt matches canonical kernel paths (`/private/var/folders/...`, `/private/tmp`).
 * Emit both the caller path and its canonical/private alias so macOS `os.tmpdir()` and
 * workspace paths under `/var` or `/tmp` match reliably without breaking literal rules.
 */
export function expandMacosSeatbeltPaths(
	paths: readonly string[],
	resolveRealpath: (target: string) => string = (target) => realpathSync(target),
): readonly string[] {
	const expanded: string[] = [];
	const seen = new Set<string>();
	const add = (candidate: string | undefined) => {
		if (!candidate || seen.has(candidate)) return;
		seen.add(candidate);
		expanded.push(candidate);
	};
	for (const raw of paths) {
		add(raw);
		add(macosPrivateAlias(raw));
		try {
			const real = resolveRealpath(raw);
			add(real);
			add(macosPrivateAlias(real));
		} catch {
			// Path may not exist yet (or unit test uses synthetic macOS path on Linux).
		}
	}
	return expanded;
}

/** Expand macOS canonical `/private/...` aliases on a sandbox policy before building Seatbelt argv. */
export function enhancePolicyForMacosSeatbelt(
	policy: SandboxPolicy,
	backend: SandboxBackendStatus,
	resolveRealpath?: (target: string) => string,
): SandboxPolicy {
	if (backend.platform !== "macos" || !backend.backendAvailable) return policy;
	return {
		...policy,
		filesystem: {
			...policy.filesystem,
			writeAllow: expandMacosSeatbeltPaths(policy.filesystem.writeAllow, resolveRealpath),
			tempWrite: expandMacosSeatbeltPaths(policy.filesystem.tempWrite, resolveRealpath),
			denyWrite: expandMacosSeatbeltPaths(policy.filesystem.denyWrite, resolveRealpath),
			readDeny: expandMacosSeatbeltPaths(policy.filesystem.readDeny, resolveRealpath),
		},
	};
}

/**
 * Harden a generated `sandbox-exec -p <profile>` argv for native macOS:
 * - permit standard char devices (`/dev/zero`, `/dev/random`, `/dev/urandom`, `/dev/dtracehelper`)
 * - replace invalid `(remote "localhost")` / `(remote "127.0.0.1")` SBPL syntax with valid
 *   `(remote ip "localhost:*")`, `(remote ip "127.0.0.1:*")`, `(remote ip "[::1]:*")`, and
 *   `(local ip "localhost:*")`.
 */
export function patchSeatbeltArgvForMacos(argv: readonly string[]): readonly string[] {
	if (argv[0] !== "sandbox-exec" || argv[1] !== "-p" || typeof argv[2] !== "string") return argv;
	let profile = argv[2];
	const ttyLine = '  (require-not (literal "/dev/tty"))';
	if (profile.includes(ttyLine) && !profile.includes("/dev/dtracehelper")) {
		const extra = MACOS_EXTRA_DEVICES.map((dev) => `  (require-not (literal ${JSON.stringify(dev)}))`).join("\n");
		profile = profile.replace(ttyLine, `${ttyLine}\n${extra}`);
	}
	profile = profile.replace(
		'(allow network-outbound (remote "localhost"))\n(allow network-outbound (remote "127.0.0.1"))',
		[
			'(allow network-outbound (remote ip "localhost:*"))',
			'(allow network-outbound (remote ip "127.0.0.1:*"))',
			'(allow network-outbound (remote ip "[::1]:*"))',
			'(allow network-inbound (local ip "localhost:*"))',
		].join("\n"),
	);
	if (profile === argv[2]) return argv;
	return [argv[0], argv[1], profile, ...argv.slice(3)];
}
