import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("Node OAuth account selection still matches the recorded fixture", () => {
	const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/record-oauth-account-fixtures.mjs", "--check"], {
		cwd: new URL("../../", import.meta.url), encoding: "utf8", timeout: 40_000,
	});
	assert.equal(run.status, 0, run.stdout + run.stderr);
	assert.match(run.stdout, /14 OAuth account cases/);
});
