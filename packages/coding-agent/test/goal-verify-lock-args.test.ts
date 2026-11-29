import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
});
