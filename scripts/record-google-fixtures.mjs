#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const check = args.includes("--check");
if (args.some((arg) => arg !== "--check")) throw new Error("usage: record-google-fixtures.mjs [--check]");
const sets = [
	{ name: "google", schema: "omk.google-request.v1", count: 25 },
	{ name: "google-tools", schema: "omk.google-tools-request.v1", count: 25 },
	{ name: "google-signature", schema: "omk.google-signature-request.v1", count: 25 },
	{ name: "google-api-mismatch", schema: "omk.google-api-mismatch-request.v1", count: 5 },
	{ name: "google-image", schema: "omk.google-image-request.v1", count: 27 },
	{ name: "google-vertex", schema: "omk.google-vertex-request.v1", count: 21 },
	{ name: "google-vertex-adc", schema: "omk.google-vertex-adc.v1", count: 89 },
	{ name: "google-stream", schema: "omk.google-stream.v1", count: 44 },
	{ name: "openai-completions-stream", schema: "omk.openai-completions-stream.v1", count: 48 },
];
for (const { name, schema, count } of sets) {
	const target = `native/omk-providers/tests/fixtures/${name}.json`;
	// Recording never rewrites an existing oracle; only --check reads it.
	if (!check && existsSync(target)) continue;
	const home = mkdtempSync(join(tmpdir(), "omk-google-"));
	try {
		const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, OMK_CODING_AGENT_DIR: join(home, "agent") };
		const run = spawnSync(process.execPath, ["--import", "tsx", `scripts/fixtures/${name}-recorder.ts`], {
			env,
			encoding: "utf8",
			timeout: 30000,
			maxBuffer: 8 * 1024 * 1024,
		});
		if (run.error || run.status !== 0) throw new Error(`${name} recorder failed: ${run.error?.message ?? run.stderr}`);
		const data = JSON.parse(run.stdout);
		if (data.schema !== schema || data.cases.length !== count) throw new Error(`incomplete ${name} oracle`);
		const text = `${JSON.stringify(data, null, 2)}\n`;
		if (/\/home\/|\/mnt\/|AIza[A-Za-z0-9]/.test(text)) throw new Error("fixture privacy scan failed");
		if (check) {
			if (readFileSync(target, "utf8") !== text) throw new Error(`Node ${name} drift`);
		} else writeFileSync(target, text, { flag: "wx" });
		console.log(`PASS: ${data.cases.length} independent Node ${name} requests`);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}
