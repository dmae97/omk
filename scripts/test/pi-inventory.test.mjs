import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const SCRIPT = new URL("../pi-inventory.mjs", import.meta.url).pathname;
const FIX = new URL("./fixtures/pi-inventory/", import.meta.url).pathname;

// Strip GIT_* (set by git hooks) so the temp repo never touches the real index.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

function setup() {
	const root = mkdtempSync(join(tmpdir(), "pi-inv-"));
	mkdirSync(join(root, "src"));
	for (const f of readdirSync(FIX).filter((f) => f.endsWith(".txt"))) cpSync(join(FIX, f), join(root, "src", f.slice(0, -4)));
	const git = (...a) => execFileSync("git", ["-C", root, ...a], { env: cleanEnv });
	git("init", "-q");
	git("add", ".");
	const out = join(root, "inv.json");
	const run = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { env: { ...cleanEnv, PI_INVENTORY_ROOT: root, PI_INVENTORY_OUT: out }, encoding: "utf8" });
	return { root, out, run };
}

test("pi-inventory catches static, type-only, dynamic, require and re-export", () => {
	const { root, out, run } = setup();
	try {
		assert.equal(run().status, 0);
		const inv = JSON.parse(readFileSync(out, "utf8"));
		const got = inv.imports.map((i) => `${i.kind} ${i.specifier}`).sort();
		assert.deepEqual(got, [
			"dynamic @earendil-works/pi-tui",
			"re-export @oh-my-pi/pi-coding-agent",
			"require @mariozechner/clipboard",
			"static @mariozechner/pi-agent-core",
			"type-only @mariozechner/pi-ai",
		]);
		assert.equal(run("--check").status, 0);
		// drop one expected entry -> --check must fail
		inv.imports.pop();
		writeFileSync(out, JSON.stringify(inv, null, "\t") + "\n");
		const r = run("--check");
		assert.equal(r.status, 1);
		assert.match(r.stderr, /differs/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-inventory uses one scope precedence for parsed imports and catch-all mentions", () => {
	const { root, out, run } = setup();
	try {
		const specifier = ["@mariozechner", "pi-scope-fixture"].join("/");
		const kinds = ["static", "type-only", "side-effect", "re-export", "dynamic", "require", "mention"];
		const code = [
			`import { x } from "${specifier}";`,
			`import type { T } from "${specifier}";`,
			`import "${specifier}";`,
			`export { x } from "${specifier}";`,
			`const lazy = import("${specifier}");`,
			`const loaded = require("${specifier}");`,
			`const literal = "${specifier}";`,
		].join("\n") + "\n";
		const cases = [
			["src/consumer.ts", "src"],
			["scripts/consumer.mjs", "scripts"],
			["scripts/test/consumer.mjs", "test"],
			["packages/fixture/vendor/src/consumer.ts", "vendored"],
			["packages/fixture/vendor/scripts/consumer.mjs", "scripts"],
		];
		for (const [path] of cases) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), code);
		}
		execFileSync("git", ["-C", root, "add", "--", ...cases.map(([path]) => path)], { env: cleanEnv });
		assert.equal(run().status, 0);
		const bytes = readFileSync(out, "utf8");
		const inv = JSON.parse(bytes);
		for (const [path, scope] of cases) {
			const rows = inv.imports.filter((row) => row.file.startsWith(`${path}:`));
			assert.equal(rows.length, kinds.length, path);
			assert.deepEqual(rows.map((row) => row.kind).sort(), [...kinds].sort(), path);
			for (const row of rows) {
				assert.equal(row.scope, scope, `${row.file} (${row.kind})`);
				assert.equal(row.specifier, specifier);
			}
		}
		assert.equal(run().status, 0);
		assert.equal(readFileSync(out, "utf8"), bytes, "regeneration must be byte-identical");
		assert.equal(run("--check").status, 0);
		const mention = inv.imports.find((row) => row.file === "scripts/consumer.mjs:7");
		assert.ok(mention);
		mention.scope = "src";
		const tampered = JSON.stringify(inv, null, "\t") + "\n";
		writeFileSync(out, tampered);
		const checked = run("--check");
		assert.equal(checked.status, 1);
		assert.match(checked.stderr, /differs/);
		assert.equal(readFileSync(out, "utf8"), tampered, "--check must not repair a wrong scope");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-inventory discovers .mts/.cts/.tsx/.mjs via git ls-files and skips non-code files", () => {
	const { root, out, run } = setup();
	try {
		// Build specifiers at runtime so this file itself does not show up in the real inventory.
		const S = (n) => ["@mariozechner", `pi-x-${n}`].join("/");
		const imp = (p) => `import { x } from "${p}";\nexport const y = x;\n`;
		writeFileSync(join(root, "src", "e.mts"), imp(S("mts")));
		writeFileSync(join(root, "src", "f.cts"), imp(S("cts")));
		writeFileSync(join(root, "src", "g.tsx"), imp(S("tsx")));
		writeFileSync(join(root, "src", "h.mjs"), imp(S("mjs")));
		writeFileSync(join(root, "src", "notes.md"), imp(S("md")));
		writeFileSync(join(root, "src", "untracked.ts"), imp(S("untracked")));
		execFileSync("git", ["-C", root, "add", "src/e.mts", "src/f.cts", "src/g.tsx", "src/h.mjs", "src/notes.md"], { env: cleanEnv });
		assert.equal(run().status, 0);
		const specs = JSON.parse(readFileSync(out, "utf8")).imports.map((i) => i.specifier);
		for (const s of [S("mts"), S("cts"), S("tsx"), S("mjs")]) assert.ok(specs.includes(s), s);
		assert.ok(!specs.includes(S("md")));
		assert.ok(!specs.includes(S("untracked")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-inventory checks tracked code after an unstaged deletion", () => {
	const { root, run } = setup();
	try {
		const legacy = join(root, "src", "legacy.ts");
		writeFileSync(legacy, "export const legacy = true;\n");
		execFileSync("git", ["-C", root, "add", "src/legacy.ts"], { env: cleanEnv });
		assert.equal(run().status, 0);
		rmSync(legacy);
		const result = run("--check");
		assert.equal(result.status, 0, result.stderr);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});


test("repo manifests carry zero core Pi runtime dependencies (only optional clipboard and gondolin example)", () => {
	const inv = JSON.parse(readFileSync(new URL("../../specs/108-pi-decoupling/pi-inventory.generated.json", import.meta.url), "utf8"));
	const forbiddenCore = inv.manifests.filter((entry) => {
		if (!entry.manifest.startsWith("packages/")) return false;
		if (entry.manifest.includes("/examples/")) return false;
		if (entry.kind === "optionalDependencies" && entry.name === ["@mariozechner", "clipboard"].join("/")) return false;
		return true;
	});
	assert.deepEqual(forbiddenCore, []);
});

test("production src imports no Pi package except the native clipboard addon", () => {
	const inv = JSON.parse(readFileSync(new URL("../../specs/108-pi-decoupling/pi-inventory.generated.json", import.meta.url), "utf8"));
	const forbidden = inv.imports.filter(
		(entry) => entry.scope === "src" && entry.specifier !== ["@mariozechner", "clipboard"].join("/"),
	);
	assert.deepEqual(forbidden, []);
	assert.deepEqual(inv.aliasConsumers.filter((file) => !/^packages\/(ai|coding-agent)\/src\//.test(file)), []);
});
