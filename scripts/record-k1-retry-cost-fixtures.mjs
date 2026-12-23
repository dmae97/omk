#!/usr/bin/env node
/** Real Node retry/cost oracle, synthetic inputs only; Rust is never an oracle. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const check = args.includes("--check");
if (args.some((arg) => arg !== "--check")) throw new Error("usage: record-k1-retry-cost-fixtures.mjs [--check]");

const targets = {
	retry: { path: "native/omk-providers/tests/fixtures/k1-retry.json", schema: "omk.k1-retry.v1" },
	cost: { path: "native/omk-providers/tests/fixtures/k1-cost.json", schema: "omk.k1-cost.v1" },
};

if (!check && existsSync(targets.retry.path) && existsSync(targets.cost.path)) {
	console.log("SKIP: k1-retry.json and k1-cost.json already exist");
	process.exit(0);
}

const home = mkdtempSync(join(tmpdir(), "omk-k1-rc-"));
try {
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: home,
		TZ: "UTC",
		OMK_CODING_AGENT_DIR: join(home, "agent"),
	};
	const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/fixtures/k1-retry-cost-recorder.ts"], {
		env,
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 8 * 1024 * 1024,
	});
	if (run.error || run.status !== 0) throw new Error(`k1 retry/cost recorder failed: ${run.error?.message ?? run.stderr}`);
	const data = JSON.parse(run.stdout);
	for (const key of ["retry", "cost"]) {
		const spec = targets[key];
		const payload = data[key];
		if (!payload || payload.schema !== spec.schema) throw new Error(`incomplete ${key} oracle`);
		const text = `${JSON.stringify(payload, null, 2)}\n`;
		if (/\/home\/|\/mnt\/|\/Users\/|sk-ant-|Bearer |AIza/.test(text)) throw new Error("fixture privacy scan failed");
		if (check) {
			if (readFileSync(spec.path, "utf8") !== text) throw new Error(`Node ${key} drift`);
		} else if (!existsSync(spec.path)) {
			writeFileSync(spec.path, text, { flag: "wx" });
		}
		console.log(`PASS: ${key} oracle verified (${spec.path})`);
	}
} finally {
	rmSync(home, { recursive: true, force: true });
}
