import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runOnboardDoctorCli } from "../src/commands/onboard-doctor-cli.ts";
import {
	computeDeterministicLockSnapshot,
	diffLockSnapshots,
	probeRustHotpaths,
} from "../src/core/rust-hotpath-bridge.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "omk-rust-hp-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Rust 3-hotpath capability bridge and deterministic lock snapshot", () => {
	it("probes all three scoped hotpaths with safe fallbacks and detects configured omk-execution-host", () => {
		const fallbackInv = probeRustHotpaths({});
		expect(fallbackInv.hotpaths.map((h) => h.kind)).toEqual(["sandbox_launcher", "file_indexer", "lock_diff_engine"]);
		expect(fallbackInv.hotpaths[0]?.backend).toBe("node_fallback");

		const dir = makeTempDir();
		const fakeBin = join(dir, "omk-execution-host");
		writeFileSync(fakeBin, "elf", "utf8");
		chmodSync(fakeBin, 0o755);
		const configuredInv = probeRustHotpaths({ OMK_RUST_EXECUTION_HOST: fakeBin });
		expect(configuredInv.hotpaths[0]).toMatchObject({
			kind: "sandbox_launcher",
			backend: "rust",
			available: true,
			binaryPath: fakeBin,
		});
	});

	it("produces order-independent SHA-256 lock manifests and detects edits, deletes, and symlink swaps", () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "a.test.ts"), "expect(1).toBe(1);\n", "utf8");
		writeFileSync(join(dir, "b.test.ts"), "expect(2).toBe(2);\n", "utf8");

		const s1 = computeDeterministicLockSnapshot(dir, ["b.test.ts", "a.test.ts"]);
		const s2 = computeDeterministicLockSnapshot(dir, ["a.test.ts", "b.test.ts", "a.test.ts"]);
		expect(s1.manifestSha256).toBe(s2.manifestSha256);
		expect(diffLockSnapshots(s1, s2)).toEqual([]);

		writeFileSync(join(dir, "a.test.ts"), "expect(1).toBe(2);\n", "utf8");
		rmSync(join(dir, "b.test.ts"));
		symlinkSync(join(dir, "a.test.ts"), join(dir, "b.test.ts"));

		const s3 = computeDeterministicLockSnapshot(dir, ["a.test.ts", "b.test.ts"]);
		expect(diffLockSnapshots(s1, s3)).toEqual(["a.test.ts", "b.test.ts"]);
		expect(s3.entries["b.test.ts"]).toMatch(/^symlink:/);
	});

	it("surfaces Rust 3-hotpath inventory through omk doctor --json sandbox check data", async () => {
		const dir = makeTempDir();
		const fakeBin = join(dir, "omk-execution-host");
		writeFileSync(fakeBin, "elf", "utf8");
		chmodSync(fakeBin, 0o755);
		const lines: string[] = [];
		const outcome = await runOnboardDoctorCli(["doctor", "--json"], {
			writeLine: (line) => lines.push(line),
			agentDir: join(dir, "agent"),
			cwd: dir,
			env: { HOME: dir, OMK_BASH_SANDBOX: "off", OMK_RUST_EXECUTION_HOST: fakeBin },
		});
		expect(outcome.handled).toBe(true);
		const report = JSON.parse(lines.join("\n")) as {
			checks: Array<{
				id: string;
				data?: { rustHotpaths?: { hotpaths: Array<{ kind: string; backend: string; binaryPath?: string }> } };
			}>;
		};
		const sandbox = report.checks.find((c) => c.id === "sandbox");
		expect(sandbox?.data?.rustHotpaths?.hotpaths.map((h) => h.kind)).toEqual([
			"sandbox_launcher",
			"file_indexer",
			"lock_diff_engine",
		]);
		expect(sandbox?.data?.rustHotpaths?.hotpaths[0]).toMatchObject({
			kind: "sandbox_launcher",
			backend: "rust",
			binaryPath: fakeBin,
		});
	});
});
