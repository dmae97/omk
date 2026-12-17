import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import {
	BANNED_NATIVE_PACKAGES,
	bannedLockPackages,
	lockfileFailures,
	nativeCrates,
	nativeSteps,
	runNativeChecks,
} from "../check-native.mjs";

test("every crate under native/ gets fmt, clippy with warnings denied and tests, locked", () => {
	const crates = nativeCrates();
	const dirs = readdirSync(new URL("../../native/", import.meta.url), { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => d.name)
		.sort();
	assert.deepEqual(
		crates.map((c) => c.split("/").at(-2)),
		dirs,
	);
	const steps = nativeSteps(crates);
	assert.equal(steps.length, crates.length * 3);
	for (const args of steps) assert.ok(args.includes("--manifest-path"));
	assert.ok(steps.filter((a) => a[0] === "clippy").every((a) => a.includes("--locked") && a.at(-1) === "warnings"));
	assert.ok(steps.filter((a) => a[0] === "test").every((a) => a.includes("--locked")));
});

test("npm run check provisions the toolchain sequentially before the parallel node tests call cargo", () => {
	const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
	const native = scripts.check.indexOf("npm run check:native");
	assert.ok(native >= 0, "check runs check:native");
	assert.ok(native < scripts.check.indexOf("npm run check:constitution"), "check:native runs before check:constitution");
});

test("a missing cargo fails instead of skipping", () => {
	const failures = runNativeChecks({ cargo: "omk-cargo-that-does-not-exist", quiet: true });
	assert.equal(failures.length, 1);
	assert.match(failures[0], /cargo not found/);
});

test("system-library and C-toolchain crates are banned from every native lockfile", () => {
	for (const name of ["openssl-sys", "native-tls", "libgit2-sys", "git2", "aws-lc-sys", "aws-lc-rs", "libz-sys"]) {
		assert.ok(BANNED_NATIVE_PACKAGES.has(name), `${name} is banned`);
	}
	assert.deepEqual(lockfileFailures(nativeCrates()), []);
});

test("a lockfile that pulls a banned crate is reported by name", () => {
	const lock = [
		"version = 4",
		"",
		"[[package]]",
		'name = "reqwest"',
		'version = "0.13.5"',
		"dependencies = [",
		' "native-tls",',
		"]",
		"",
		"[[package]]",
		'name = "openssl-sys"',
		'version = "0.9.104"',
		"",
		"[[package]]",
		'name = "native-tls"',
		'version = "0.2.14"',
	].join("\n");
	assert.deepEqual(bannedLockPackages(lock), ["native-tls", "openssl-sys"]);
	assert.deepEqual(bannedLockPackages('[[package]]\nname = "rustls"\nversion = "0.23.0"\n'), []);
});

test("a crate without a committed Cargo.lock fails the --locked contract", () => {
	const failures = lockfileFailures(["/nonexistent/omk-ghost/Cargo.toml"]);
	assert.equal(failures.length, 1);
	assert.match(failures[0], /Cargo\.lock missing/);
});
