/**
 * Open-core boundary: the AdaptOrch/PESCO policy-synthesis core never enters this repository.
 *
 * Run: node --test scripts/test/
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { findOpenCoreLeaks, OPEN_CORE_SYMBOLS } from "../check-open-core.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const guardPath = join(root, "scripts", "check-open-core.mjs");
const read = (files) => (path) => files[path];

describe("open-core boundary", () => {
	it("flags each core symbol with its file and line", () => {
		for (const symbol of OPEN_CORE_SYMBOLS) {
			const files = { "packages/x/src/a.ts": `const ok = 1;\nimport { ${symbol} } from "./core";\n` };
			assert.deepEqual(findOpenCoreLeaks(Object.keys(files), read(files)), [
				{ path: "packages/x/src/a.ts", line: 2, symbol },
			]);
		}
	});

	it("ignores longer identifiers that only contain a symbol", () => {
		const files = { "a.ts": "const my_pareto_splice_count = 1;\nconst rs_proposer2 = 0;\n" };
		assert.deepEqual(findOpenCoreLeaks(Object.keys(files), read(files)), []);
	});

	it("skips unreadable or binary files instead of failing the scan", () => {
		const files = { "a.png": undefined, "b.ts": "pareto_splice()" };
		assert.deepEqual(
			findOpenCoreLeaks(Object.keys(files), read(files)).map((leak) => leak.path),
			["b.ts"],
		);
	});

	it("passes on the current tree", () => {
		const result = spawnSync(process.execPath, [guardPath], { cwd: root, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
	});
});
