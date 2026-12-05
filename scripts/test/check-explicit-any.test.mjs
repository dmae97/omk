import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareToBaseline, countExplicitAny } from "../check-explicit-any.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("counts every type position that names any", () => {
	const source = [
		"function f(a: any, ...rest: any[]): any {",
		"	const m: Record<string, any> = {};",
		"	return a as any;",
		"}",
		"type Box<T = any> = { v: T };",
		"const list = new Array<any>();",
	].join("\n");
	assert.equal(countExplicitAny(source), 7);
});

test("ignores any in comments, strings and value identifiers", () => {
	const source = [
		"// value: any",
		"/* as any */",
		'const label = "press any key";',
		"const tpl = `cast as any`;",
		"const first = await Promise.any([a, b]);",
		"const any = 1;",
		"const known: unknown = JSON.parse(text);",
	].join("\n");
	assert.equal(countExplicitAny(source), 0);
});

test("fails only on growth and reports files that shrank", () => {
	const baseline = { "a.ts": 2, "b.ts": 1, "gone.ts": 3 };
	const current = { "a.ts": 3, "b.ts": 1, "new.ts": 1 };
	assert.deepEqual(compareToBaseline(current, baseline), {
		grown: ["a.ts: 3 explicit any, baseline 2", "new.ts: 1 explicit any, baseline 0"],
		shrank: ["gone.ts"],
	});
	assert.deepEqual(compareToBaseline({ "a.ts": 1 }, baseline).grown, []);
});

test("passes on the current tree", () => {
	const result = spawnSync(process.execPath, [join(root, "scripts", "check-explicit-any.mjs")], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
});
