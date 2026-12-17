#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export function nativeCrates() {
	return readdirSync(join(ROOT, "native"), { withFileTypes: true })
		.filter((d) => d.isDirectory() && existsSync(join(ROOT, "native", d.name, "Cargo.toml")))
		.map((d) => join(ROOT, "native", d.name, "Cargo.toml"))
		.sort();
}

export function nativeSteps(crates) {
	return crates.flatMap((m) => [
		["fmt", "--check", "--manifest-path", m],
		["clippy", "--locked", "--manifest-path", m, "--all-targets", "--", "-D", "warnings"],
		["test", "--locked", "--manifest-path", m],
	]);
}

// Crates that link system libraries or need a C toolchain beyond `cc` break static
// musl and cross builds. TLS stays on rustls+ring; git goes through the git CLI.
export const BANNED_NATIVE_PACKAGES = new Set([
	"openssl",
	"openssl-sys",
	"native-tls",
	"hyper-tls",
	"tokio-native-tls",
	"git2",
	"libgit2-sys",
	"libssh2-sys",
	"libz-sys",
	"curl",
	"curl-sys",
	"aws-lc-rs",
	"aws-lc-sys",
	"bindgen",
]);

export function bannedLockPackages(lockText) {
	const names = new Set();
	for (const match of lockText.matchAll(/^name = "([^"]+)"$/gm)) {
		if (BANNED_NATIVE_PACKAGES.has(match[1])) names.add(match[1]);
	}
	return [...names].sort();
}

export function lockfileFailures(crates) {
	const failures = [];
	for (const manifest of crates) {
		const label = relative(ROOT, manifest);
		const lock = join(dirname(manifest), "Cargo.lock");
		if (!existsSync(lock)) {
			failures.push(`${label}: Cargo.lock missing; --locked needs a committed lockfile`);
			continue;
		}
		const banned = bannedLockPackages(readFileSync(lock, "utf8"));
		if (banned.length) failures.push(`${label}: banned native dependency ${banned.join(", ")}`);
	}
	return failures;
}

export function runNativeChecks({ cargo = "cargo", quiet = false } = {}) {
	const failures = lockfileFailures(nativeCrates());
	if (!quiet) for (const failure of failures) process.stderr.write(`${failure}\n`);
	for (const args of nativeSteps(nativeCrates())) {
		const label = `cargo ${args[0]} ${relative(ROOT, args[args.indexOf("--manifest-path") + 1])}`;
		const result = spawnSync(cargo, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
		if (result.error?.code === "ENOENT") return [`${label}: cargo not found; install the toolchain in rust-toolchain.toml`];
		if (result.error || result.status !== 0) {
			failures.push(`${label}: exit ${result.status ?? result.error?.message}`);
			if (!quiet) process.stderr.write(result.stdout + result.stderr);
		} else if (!quiet) console.log(`ok ${label}`);
	}
	return failures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const failures = runNativeChecks();
	for (const failure of failures) console.error(`FAIL ${failure}`);
	process.exitCode = failures.length ? 1 : 0;
}
