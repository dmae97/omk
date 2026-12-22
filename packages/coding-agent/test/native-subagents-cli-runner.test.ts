import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const packageRoot = resolve(import.meta.dirname, "..");

// The CLI never loads the SDK barrel, so its own entry must bring in the session runner.
it("the CLI entry registers the native subagent session runner", () => {
	const root = mkdtempSync(join(tmpdir(), "omk-cli-runner-"));
	try {
		const hook = pathToFileURL(join(packageRoot, "src/core/subagents/runner-hook.ts")).href;
		const out = join(root, "runner.txt");
		writeFileSync(
			join(root, "probe.mjs"),
			`import { writeFileSync } from "node:fs";
const hook = await import(${JSON.stringify(hook)});
process.on("exit", () => writeFileSync(${JSON.stringify(out)}, typeof hook.getDefaultSubagentRunnerFactory()));`,
		);
		const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
		const result = spawnSync(
			process.execPath,
			["--import", tsx, "--import", join(root, "probe.mjs"), join(packageRoot, "src/cli.ts"), "--help"],
			{
				cwd: root,
				encoding: "utf8",
				env: {
					PATH: process.env.PATH,
					HOME: root,
					OMK_CODING_AGENT_DIR: root,
					OMK_PACKAGE_DIR: packageRoot,
					OMK_OFFLINE: "1",
				},
			},
		);
		expect(result.status, result.stderr).toBe(0);
		expect(readFileSync(out, "utf8")).toBe("function");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);
