/**
 * Read-only CLI inspection of OMK's active built-in and opt-in harness flags and model routing:
 *
 *   omk doctor harness [--json] [--model <provider/id>]
 */

import { APP_NAME, getAgentDir } from "../config.ts";
import { collectHarnessDoctorReport, type HarnessDoctorReport } from "../core/harness-doctor.ts";
import { SettingsManager } from "../core/settings-manager.ts";

const USAGE = `Usage: ${APP_NAME} doctor harness [--json] [--model <provider/id>]`;

export interface HarnessDoctorCliDependencies {
	readonly writeLine?: (line: string) => void;
	readonly agentDir?: string;
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
}

function renderReport(report: HarnessDoctorReport, writeLine: (line: string) => void): void {
	writeLine(
		`${APP_NAME} doctor harness (${report.summary.builtinActive}/${report.summary.builtinTotal} built-ins, ${report.summary.optInActive}/${report.summary.optInTotal} opt-ins, ${report.summary.warningCount} warning(s))`,
	);
	const modelStage = report.modelHarness?.frontier
		? `${report.modelHarness.frontier.family}/${report.modelHarness.frontier.tier}`
		: (report.modelHarness?.modelRef ?? "none");
	writeLine(
		`[BUILT-IN ${report.summary.builtinActive}/${report.summary.builtinTotal}] ─▶ [OPT-IN ${report.summary.optInActive}/${report.summary.optInTotal}] ─▶ [MODEL ${modelStage}] ─▶ [WARN ${report.summary.warningCount}]`,
	);

	const activeOptIns = report.optIns.filter((entry) => entry.enabled);
	if (activeOptIns.length > 0) {
		writeLine("Active opt-in harnesses:");
		for (const entry of activeOptIns) {
			writeLine(`  + ${entry.key} (${entry.envVar}=${entry.effectiveValue}, source=${entry.source})`);
		}
	} else {
		writeLine("Active opt-in harnesses: none (G0 defaults)");
	}

	const disabledBuiltins = report.builtins.filter((entry) => !entry.enabled);
	if (disabledBuiltins.length > 0) {
		writeLine("Disabled built-ins:");
		for (const entry of disabledBuiltins) {
			writeLine(`  - ${entry.envVar}=${entry.effectiveValue} (source=${entry.source})`);
		}
	}

	if (report.modelHarness) {
		const mh = report.modelHarness;
		const frontierText = mh.frontier
			? `${mh.frontier.family}/${mh.frontier.tier} (${mh.frontier.active ? "active" : "inactive"}, playbook=${mh.frontier.playbookPresent ? mh.frontier.playbookFilename : "none"})`
			: "unmapped";
		writeLine(
			`Model harness (${mh.modelRef}): preset=${mh.promptPresetId ?? "none"} · deepseek=${mh.deepseekHarness ? "yes" : "no"} · frontier=${frontierText}`,
		);
	}

	if (report.warnings.length > 0) {
		writeLine("Warnings:");
		for (const warning of report.warnings) {
			writeLine(`  [${warning.severity}] ${warning.code}: ${warning.message}`);
		}
	}
}

export async function runHarnessDoctorCli(
	args: readonly string[],
	deps: HarnessDoctorCliDependencies = {},
): Promise<{ readonly handled: boolean; readonly exitCode: number }> {
	if (args[0] !== "doctor" || args[1] !== "harness") {
		return { handled: false, exitCode: 0 };
	}
	const writeLine = deps.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));

	let json = false;
	let modelOverride: string | undefined;
	const rest = args.slice(2);
	for (let i = 0; i < rest.length; i += 1) {
		const arg = rest[i];
		if (arg === "--json") {
			json = true;
			continue;
		}
		if (arg === "--help" || arg === "-h") {
			writeLine(`${USAGE}\nInspect active built-in/opt-in harness flags, model profile resolution, and conflicts.`);
			return { handled: true, exitCode: 0 };
		}
		if (arg === "--model") {
			const next = rest[i + 1];
			if (!next || next.startsWith("-")) {
				writeLine("Error: --model requires a <provider/id> value.");
				writeLine(USAGE);
				return { handled: true, exitCode: 2 };
			}
			modelOverride = next;
			i += 1;
			continue;
		}
		writeLine(`Unknown option: ${arg}`);
		writeLine(USAGE);
		return { handled: true, exitCode: 2 };
	}

	const agentDir = deps.agentDir ?? getAgentDir();
	const cwd = deps.cwd ?? process.cwd();
	const env = deps.env ?? process.env;
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const globalSettings = settingsManager.getGlobalSettings();
	const defaultProvider = settingsManager.getDefaultProvider();
	const defaultModel = settingsManager.getDefaultModel();
	const modelRef =
		modelOverride ??
		(defaultProvider && defaultModel ? `${defaultProvider}/${defaultModel}` : defaultModel || undefined);

	const report = collectHarnessDoctorReport({
		env,
		globalHarnessFlags: globalSettings.harnessFlags,
		agentDir,
		modelRef,
		toolSchedulerSetting: globalSettings.agent?.toolScheduler,
	});

	if (json) writeLine(JSON.stringify(report, null, 2));
	else renderReport(report, writeLine);

	return { handled: true, exitCode: 0 };
}
