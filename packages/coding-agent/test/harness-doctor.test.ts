import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runHarnessDoctorCli } from "../src/commands/harness-doctor-cli.ts";
import { runCommand } from "../src/commands/run-command.ts";
import { collectHarnessDoctorReport, HARNESS_DOCTOR_SCHEMA_VERSION } from "../src/core/harness-doctor.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDirs() {
	const root = mkdtempSync(join(tmpdir(), "omk-harness-doctor-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "repo");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".omk"), { recursive: true });
	return { agentDir, cwd };
}

describe("harness-doctor report and CLI", () => {
	it("reports G0 defaults cleanly with zero warnings when no opt-in flags are configured", () => {
		const report = collectHarnessDoctorReport({ env: {} });
		expect(report.schemaVersion).toBe(HARNESS_DOCTOR_SCHEMA_VERSION);
		expect(report.summary.builtinActive).toBe(report.summary.builtinTotal);
		expect(report.summary.optInActive).toBe(0);
		expect(report.summary.optInTotal).toBe(22);
		expect(report.summary.warningCount).toBe(0);
		expect(report.modelHarness).toBeNull();
	});

	it("tracks provenance (env > global-settings > default) and resolves frontier model profiles + playbooks", () => {
		const { agentDir } = makeDirs();
		writeFileSync(join(agentDir, "openai.md"), "# OpenAI Operator Playbook\n");

		const report = collectHarnessDoctorReport({
			env: {
				OMK_FRONTIER_HARNESS: "1",
				OMK_READ_DEDUP: "0",
			},
			globalHarnessFlags: {
				readDedup: true,
				toolCircuitBreaker: true,
				writeStaleGuard: "enforce",
				editOscillationGuard: true,
				fileCheckpoints: true,
			},
			agentDir,
			modelRef: "openai-codex/gpt-6.2-sol",
		});

		const byVar = new Map(report.optIns.map((entry) => [entry.envVar, entry]));
		expect(byVar.get("OMK_FRONTIER_HARNESS")).toMatchObject({ enabled: true, source: "env" });
		expect(byVar.get("OMK_READ_DEDUP")).toMatchObject({ enabled: false, effectiveValue: "0", source: "env" });
		expect(byVar.get("OMK_TOOL_CIRCUIT_BREAKER")).toMatchObject({ enabled: true, source: "global-settings" });
		expect(byVar.get("OMK_WRITE_STALE_GUARD")).toMatchObject({
			enabled: true,
			effectiveValue: "1",
			source: "global-settings",
		});
		expect(report.modelHarness).toMatchObject({
			modelRef: "openai-codex/gpt-6.2-sol",
			promptPresetId: "gpt-6-astra",
			deepseekHarness: false,
			frontier: expect.objectContaining({
				active: true,
				family: "openai-codex",
				ecosystem: "paid-frontier",
				tier: "flagship",
				playbookFilename: "openai.md",
				playbookPresent: true,
			}),
		});
		expect(report.warnings).toHaveLength(0);
	});

	it("detects conflicting and unrecognized harness flag combinations", () => {
		const report = collectHarnessDoctorReport({
			env: {
				OMK_BASH_READONLY_CLAIMS: "1",
				OMK_TOOL_SCHEDULER: "waves-v1",
				OMK_FRONTIER_HARNESS: "1",
				OMK_PROMPT_PRESET: "0",
				OMK_SKILL_ADMISSION: "0",
				OMK_WRITE_STALE_GUARD: "strict-typo",
				OMK_EDIT_OSCILLATION_GUARD: "1",
				OMK_FINISH_CHECK_REVERIFY: "1",
			},
		});

		const codes = report.warnings.map((w) => w.code);
		expect(codes).toEqual([
			"bash_readonly_claims_with_waves_v1",
			"frontier_harness_with_prompt_preset_off",
			"skill_auto_load_without_admission",
			"write_stale_guard_unrecognized",
			"edit_oscillation_without_checkpoints",
			"finish_check_reverify_without_budget",
		]);
	});

	it("runs omk doctor harness CLI in JSON, human, help, and error modes while ignoring project settings", async () => {
		const { agentDir, cwd } = makeDirs();
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				defaultProvider: "anthropic",
				defaultModel: "claude-opus-4-6",
				harnessFlags: {
					frontierHarness: true,
					readDedup: true,
					fileCheckpoints: true,
				},
			}),
		);
		writeFileSync(
			join(cwd, ".omk", "settings.json"),
			JSON.stringify({
				harnessFlags: {
					frontierHarness: false,
					toolCircuitBreaker: true,
				},
			}),
		);

		const jsonLines: string[] = [];
		const jsonOutcome = await runHarnessDoctorCli(["doctor", "harness", "--json"], {
			agentDir,
			cwd,
			env: {},
			writeLine: (line) => jsonLines.push(line),
		});
		expect(jsonOutcome).toEqual({ handled: true, exitCode: 0 });
		const parsed = JSON.parse(jsonLines.join("\n"));
		expect(parsed.summary.optInActive).toBe(3);
		expect(parsed.modelHarness.frontier.family).toBe("claude");

		const humanLines: string[] = [];
		const humanOutcome = await runHarnessDoctorCli(["doctor", "harness", "--model", "deepseek/deepseek-r1"], {
			agentDir,
			cwd,
			env: {},
			writeLine: (line) => humanLines.push(line),
		});
		expect(humanOutcome).toEqual({ handled: true, exitCode: 0 });
		const humanOutput = humanLines.join("\n");
		expect(humanOutput).toContain("[BUILT-IN");
		expect(humanOutput).toContain("─▶ [OPT-IN 3/22]");
		expect(humanOutput).toContain("Active opt-in harnesses:");
		expect(humanOutput).toContain("deepseek/deepseek-r1");
		expect(humanOutput).toContain("deepseek=yes");
		expect(humanOutput).toContain("deepseek/reasoning");

		const badOutcome = await runHarnessDoctorCli(["doctor", "harness", "--bogus"], {
			agentDir,
			cwd,
			env: {},
			writeLine: () => {},
		});
		expect(badOutcome).toEqual({ handled: true, exitCode: 2 });

		const helpOutcome = await runCommand(["doctor", "harness", "--help"]);
		expect(helpOutcome).toEqual({ handled: true, exitCode: 0 });
	});
});
