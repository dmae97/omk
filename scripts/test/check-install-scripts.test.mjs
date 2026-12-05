import assert from "node:assert/strict";
import { test } from "node:test";
import { checkInstallScripts } from "../check-install-scripts.mjs";

function lock(extra = {}) {
	return {
		packages: {
			"": { name: "root" },
			"packages/cli": { name: "cli", dependencies: { lib: "1" } },
			"packages/cli/examples/ext": { name: "ext", dependencies: { native: "1" } },
			"node_modules/lib": { version: "1", dependencies: { deep: "1" } },
			"node_modules/deep": { version: "1", hasInstallScript: true },
			"node_modules/native": { version: "1", hasInstallScript: true },
			...extra,
		},
	};
}

test("allowlisted install scripts in the shipped closure pass; example-only ones are ignored", () => {
	assert.deepEqual(checkInstallScripts(lock(), { deep: "reason" }), []);
});

test("a new install script reached from a published package fails", () => {
	assert.deepEqual(checkInstallScripts(lock(), {}), ["deep (node_modules/deep) runs an install script and is not allowlisted"]);
});

test("nested node_modules resolve before the root copy, and stale allowlist entries fail", () => {
	const nested = lock({ "node_modules/lib/node_modules/deep": { version: "2" } });
	assert.deepEqual(checkInstallScripts(nested, { deep: "reason" }), ["deep is allowlisted but no longer runs an install script; remove it"]);
});

test("a published workspace package with its own install hook fails", () => {
	const own = lock();
	own.packages["packages/cli"].scripts = { postinstall: "node setup.js" };
	assert.deepEqual(checkInstallScripts(own, { deep: "reason" }), ["packages/cli declares postinstall"]);
});
