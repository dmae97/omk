#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const check = args.includes("--check");
if (args.some((arg) => arg !== "--check")) throw new Error("usage: record-google-fixtures.mjs [--check]");
const name = "google";
const schema = "omk.google-request.v1";
const count = 25;
const home = mkdtempSync(join(tmpdir(), "omk-google-"));
try {
	const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, OMK_CODING_AGENT_DIR: join(home, "agent") };
	const run = spawnSync(process.execPath, ["--import", "tsx", `scripts/fixtures/${name}-recorder.ts`], {
		env,
		encoding: "utf8",
		timeout: 30000,
		maxBuffer: 8 * 1024 * 1024,
	});
	if (run.error || run.status !== 0) throw new Error(`google recorder failed: ${run.error?.message ?? run.stderr}`);
	const data = JSON.parse(run.stdout);
	if (data.schema !== schema || data.cases.length !== count) throw new Error("incomplete google oracle");
	const text = `${JSON.stringify(data, null, 2)}\n`;
	if (/\/home\/|\/mnt\/|AIza[A-Za-z0-9]/.test(text)) throw new Error("fixture privacy scan failed");
	const target = `native/omk-providers/tests/fixtures/${name}.json`;
	if (check) {
		if (readFileSync(target, "utf8") !== text) throw new Error("Node google drift");
	} else writeFileSync(target, text, { flag: "wx" });
	console.log(`PASS: ${data.cases.length} independent Node google requests`);
} finally {
	rmSync(home, { recursive: true, force: true });
}
