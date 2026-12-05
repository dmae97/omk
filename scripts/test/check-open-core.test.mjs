/**
 * Open-core boundary: server-only core identifiers never enter this public repository,
 * and the guard itself stores only their digests.
 *
 * Run: node --test scripts/test/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DENIED_DIGESTS, digestIdentifier, findOpenCoreLeaks } from "../check-open-core.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const guardPath = join(root, "scripts", "check-open-core.mjs");
const probe = "zz_open_core_probe";
const denied = new Set([digestIdentifier(probe)]);
const read = (files) => (path) => files[path];

describe("open-core boundary", () => {
	it("reports the file and line of a denied identifier", () => {
		const files = { "packages/x/src/a.ts": `const ok = 1;\nimport { ${probe} } from "./core";\n` };
		assert.deepEqual(findOpenCoreLeaks(Object.keys(files), read(files), denied), [
			{ path: "packages/x/src/a.ts", line: 2 },
		]);
	});

	it("ignores identifiers that only contain a denied one", () => {
		const files = { "a.ts": `const my_${probe}_count = 1;\nconst ${probe}2 = 0;\n` };
		assert.deepEqual(findOpenCoreLeaks(Object.keys(files), read(files), denied), []);
	});

	it("skips unreadable or binary files instead of failing the scan", () => {
		const files = { "a.png": undefined, "b.ts": `${probe}()` };
		assert.deepEqual(
			findOpenCoreLeaks(Object.keys(files), read(files), denied).map((leak) => leak.path),
			["b.ts"],
		);
	});

	it("stores digests only, never identifier text", () => {
		assert.ok(DENIED_DIGESTS.size > 0);
		for (const digest of DENIED_DIGESTS) assert.match(digest, /^[0-9a-f]{64}$/);
	});

	it("prints the digest of names read from stdin without echoing them", () => {
		const result = spawnSync(process.execPath, [guardPath, "--digest"], {
			cwd: root,
			encoding: "utf8",
			input: `${probe}\n`,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), digestIdentifier(probe));
	});

	it("passes on the current tree", () => {
		const result = spawnSync(process.execPath, [guardPath], { cwd: root, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		assert.doesNotMatch(readFileSync(guardPath, "utf8"), new RegExp(probe));
	});
});
