import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findForbiddenPackedPaths, findForbiddenReleaseContent } from "../check-release-surface.mjs";

describe("release-surface PESCO and private-RSI leakage guard", () => {
	it("rejects PESCO and private-RSI paths in packed npm tarballs", () => {
		const hits = findForbiddenPackedPaths([
			"dist/index.js",
			"dist/core/pesco-adapter.js",
			`docs/${["private", "rsi"].join("-")}-notes.md`,
			"dist/core/reasoning-router-rsi-promotion.js",
			"dist/core/reasoning-router-task-promotion.js",
		]);
		assert.deepEqual(hits, [
			{ path: "dist/core/pesco-adapter.js", rule: "private PESCO artifact path" },
			{ path: `docs/${["private", "rsi"].join("-")}-notes.md`, rule: "private RSI artifact path" },
			{ path: "dist/core/reasoning-router-rsi-promotion.js", rule: "private RSI artifact path" },
		]);
	});

	it("rejects PESCO references, private-RSI references, and owner private-home paths in shipped file content", () => {
		const contents = {
			"dist/clean.js": "export const ok = true;\n",
			"docs/guide.md": "This mentions SCM/PESCO validation internals.\n",
			"dist/leak-rsi.js": 'export const mode = "rsi-bias-spec/v1";\n',
			"dist/leak-home.js": 'const p = "/home/alice/.omk/agent/extensions/local.ts";\n',
		};
		const hits = findForbiddenReleaseContent(Object.keys(contents), (p) => contents[p]);
		assert.deepEqual(hits, [
			{ path: "docs/guide.md", rule: "private PESCO reference" },
			{ path: "dist/leak-rsi.js", rule: "private RSI reference" },
			{ path: "dist/leak-home.js", rule: "owner private agent-home path" },
		]);
	});
});
