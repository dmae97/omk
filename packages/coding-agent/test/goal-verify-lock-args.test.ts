import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseVerifyCommandText } from "../src/core/extensions/builtin/goal-controller-verify-args.ts";
import { lockedPathViolation, snapshotLockedPaths } from "../src/core/goal-locks.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("/goal verify lock flags", () => {
	it("reads lock flags only before the command", () => {
		expect(parseVerifyCommandText("verify --lock-tests --lock a.sh --force npm test -- --lock b")).toMatchObject({
			command: "npm test -- --lock b",
			locks: ["a.sh"],
			lockTests: true,
			force: true,
		});
		expect(parseVerifyCommandText("verify npm test")).toMatchObject({ locks: [], lockTests: false });
		expect(() => parseVerifyCommandText("verify --lock-tests")).toThrow("need the acceptance command");
	});

	it("reads its flags in any order before the command and leaves the rest to it", () => {
		expect(parseVerifyCommandText("verify --rerun --auto --reuse tsc -b --force")).toMatchObject({
			command: "tsc -b --force",
			force: true,
			auto: true,
			reuse: true,
		});
		expect(parseVerifyCommandText("verify pytest --auto && npm run lint -- --rerun")).toMatchObject({
			command: "pytest --auto && npm run lint -- --rerun",
			force: false,
			auto: false,
		});
		vi.stubEnv("OMK_REQUIRED_TOOLS", "1");
		try {
			expect(parseVerifyCommandText("verify --requires a__b --force npm test --reuse")).toMatchObject({
				command: "npm test --reuse",
				tools: ["a__b"],
				force: true,
				reuse: false,
			});
			expect(() => parseVerifyCommandText("verify --requires a__b --force")).toThrow("--requires needs");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("refuses lock paths outside the workspace and reports deletions", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "omk-goal-lock-")));
		roots.push(root);
		expect(() => snapshotLockedPaths(root, ["../x"], false)).toThrow("inside the workspace");
		expect(() => snapshotLockedPaths(root, [join(root, "x")], false)).toThrow("inside the workspace");

		execFileSync("git", ["init", "-q"], { cwd: root });
		mkdirSync(join(root, "pkg", "src"), { recursive: true });
		writeFileSync(join(root, "pkg", "src", "a.test.ts"), "x");
		writeFileSync(join(root, "pkg", "src", "a.ts"), "x");
		const snapshot = snapshotLockedPaths(root, [], true);
		expect([...snapshot.keys()]).toEqual(["pkg/src/a.test.ts"]);
		rmSync(join(root, "pkg", "src", "a.test.ts"));
		expect(lockedPathViolation(root, snapshot)).toBe("locked paths changed: pkg/src/a.test.ts");
	});

	it("never reads through links and keeps unsafe paths apart from missing ones", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "omk-goal-lock-")));
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "omk-goal-lock-out-")));
		roots.push(root, outside);
		writeFileSync(join(outside, "secret.txt"), "outside");
		writeFileSync(join(outside, "other.txt"), "outside");
		symlinkSync(outside, join(root, "linkdir"), "dir");
		expect(() => snapshotLockedPaths(root, ["linkdir/secret.txt"], false)).toThrow("outside the workspace");

		symlinkSync(join(outside, "secret.txt"), join(root, "check.sh"));
		const snapshot = snapshotLockedPaths(root, ["check.sh"], false);
		expect(snapshot.get("check.sh")).toBe(`symlink:${join(outside, "secret.txt")}`);
		rmSync(join(root, "check.sh"));
		symlinkSync(join(outside, "other.txt"), join(root, "check.sh"));
		expect(lockedPathViolation(root, snapshot)).toBe("locked paths changed: check.sh");

		writeFileSync(join(root, "fifo-target"), "x");
		const fifo = snapshotLockedPaths(root, ["fifo-target"], false);
		rmSync(join(root, "fifo-target"));
		execFileSync("mkfifo", [join(root, "fifo-target")]);
		expect(lockedPathViolation(root, fifo)).toBe("locked paths changed: fifo-target");
	});

	it.skipIf(process.getuid?.() === 0)(
		"refuses to lock an unreadable file and tells it apart from a deleted one",
		() => {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "omk-goal-lock-")));
			roots.push(root);
			writeFileSync(join(root, "a.sh"), "x");
			chmodSync(join(root, "a.sh"), 0o000);
			expect(() => snapshotLockedPaths(root, ["a.sh"], false)).toThrow("cannot read");
			chmodSync(join(root, "a.sh"), 0o644);
			const snapshot = snapshotLockedPaths(root, ["a.sh"], false);
			chmodSync(join(root, "a.sh"), 0o000);
			expect(lockedPathViolation(root, snapshot)).toBe("locked paths changed: a.sh");
			chmodSync(join(root, "a.sh"), 0o644);
		},
	);
});
