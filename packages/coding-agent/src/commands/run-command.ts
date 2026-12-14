import { mayBeRunCommand } from "../cli/subcommand-words.ts";
import type { VerifiedRunRuntime } from "../core/verified-run/session-port.ts";
import { runAdaptOrchDoctorCli } from "./adaptorch-doctor-cli.ts";
import { runCodexUltraCommand } from "./codex-ultra.ts";
import { runDoctorProviderCli } from "./doctor-provider-cli.ts";
import { runEvalCli } from "./eval-cli.ts";
import { runExploreCommand } from "./explore.ts";
import { runHarnessDoctorCli } from "./harness-doctor-cli.ts";
import { runOnboardDoctorCli } from "./onboard-doctor-cli.ts";
import { runProviderAdoptCli } from "./provider-adopt-cli.ts";
import { runProviderSyncCli } from "./provider-sync-cli.ts";
import { runResourceDoctorCli } from "./resource-doctor-cli.ts";
import { runRouterFeedbackCli } from "./router-feedback-cli.ts";
import { runSdkSessionCli } from "./sdk-session-cli.ts";
import { runSessionDoctorCli } from "./session-doctor-cli.ts";
import { runStatsCli } from "./stats-cli.ts";
import { runVerifiedRunCli } from "./verified-run-cli.ts";

type CliOutcome = { readonly handled: boolean; readonly exitCode: number };

const COMMANDS: ReadonlyArray<(args: string[]) => CliOutcome | Promise<CliOutcome>> = [
	runCodexUltraCommand,
	runExploreCommand,
	runSessionDoctorCli,
	runDoctorProviderCli,
	runResourceDoctorCli,
	runAdaptOrchDoctorCli,
	runHarnessDoctorCli,
	runOnboardDoctorCli,
	runStatsCli,
	runSdkSessionCli,
	runRouterFeedbackCli,
	runEvalCli,
];

/** Each handler owns a distinct prefix; preserve the first handled outcome. */
export async function runCommand(args: string[], runtime?: VerifiedRunRuntime): Promise<CliOutcome> {
	// main.ts imports this module only when the same check passes (spec 043).
	if (!mayBeRunCommand(args)) return { handled: false, exitCode: 0 };
	const providerAdopt = await runProviderAdoptCli(args);
	if (providerAdopt.handled) return providerAdopt;
	const providerSync = await runProviderSyncCli(args);
	if (providerSync.handled) return providerSync;
	const verifiedRun = await runVerifiedRunCli(args, runtime);
	if (verifiedRun.handled) return verifiedRun;
	for (const command of COMMANDS) {
		const outcome = await command(args);
		if (outcome.handled) return outcome;
	}
	return { handled: false, exitCode: 0 };
}
