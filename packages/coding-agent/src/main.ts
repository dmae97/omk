/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import * as fs from "node:fs";
import * as net from "node:net";
import { createInterface } from "node:readline";
import chalk from "chalk";
import { type ImageContent, modelsAreEqual } from "omk-ai";
import { type Args, type Mode, parseArgs, printHelp } from "./cli/args.ts";
import { processFileArguments } from "./cli/file-processor.ts";
import { buildInitialMessage } from "./cli/initial-message.ts";
import { attachSessionTransports } from "./cli/mcp-attach.ts";
import { loadModelContractOrExit } from "./cli/model-contract.ts";
import { isPackageCliCommand, isPackageDoctorCommand } from "./cli/package-commands.ts";
import { applyCliTrust, isInteractiveTrustSession } from "./cli/project-trust-gate.ts";
import { isExplicitExtensionDiagnostic, resolveCliPaths } from "./cli/resource-paths.ts";
import { isQuotaCommand, mayBeRunCommand } from "./cli/subcommand-words.ts";
import { runInitCli } from "./commands/init-cli.ts";
import { ENV_SESSION_DIR, expandTildePath, getAgentDir, getPackageDir, VERSION } from "./config.ts";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "./core/agent-session-runtime.ts";
import {
	type AgentSessionRuntimeDiagnostic,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.ts";
import { formatNoModelsAvailableMessage } from "./core/auth-guidance.ts";
import { AuthStorage } from "./core/auth-storage.ts";
import { collectSettingsDiagnostics, reportDiagnostics } from "./core/cli-diagnostics.ts";
import type { ExtensionFactory } from "./core/extensions/types.ts";
import { applyGlobalHarnessFlagsToEnv } from "./core/harness-flag-settings.ts";
import { applyGlobalApexHarnessFlagsToEnv } from "./core/harness-profile.ts";
import { scheduleHttpDispatcher } from "./core/http-dispatcher-install.ts";
import type { ModelRegistry } from "./core/model-registry.ts";
import { resolveCliModel, resolveModelScope, type ScopedModel } from "./core/model-resolver.ts";
import { restoreStdout, takeOverStdout } from "./core/output-guard.ts";
import { withAllowScriptsHint } from "./core/package-install-args.ts";
import { captureStartupProjectTrust } from "./core/project-trust-env.ts";
import { selectCoreRuntimeAtStartup } from "./core/rust-core-runtime-bridge.ts";
import type { CreateAgentSessionOptions } from "./core/sdk.ts";
import { getMissingSessionCwdIssue, MissingSessionCwdError } from "./core/session-cwd.ts";
import { assertValidSessionId, SessionManager } from "./core/session-manager.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { printTimings, resetTimings, time } from "./core/timings.ts";
import { runMigrations, showDeprecationWarnings } from "./migrations.ts";
import { settlePrintModeExit } from "./modes/print-exit-guard.ts";
import { runPrintMode } from "./modes/print-mode.ts";
import { normalizePath, resolvePath } from "./utils/paths.ts";
import { cleanupWindowsSelfUpdateQuarantine } from "./utils/windows-self-update.ts";

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

export { isExplicitExtensionDiagnostic, resolveCliPaths };

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 *
 * Non-TTY stdin that never ends (some IDE/terminal hosts keep fd0 open) used to
 * hang forever here — that looked like "omk" with no response. Bound the wait:
 * if no bytes arrive quickly and nothing is buffered, treat as empty.
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	// Already drained
	if (process.stdin.readableEnded) {
		return undefined;
	}

	const idleMs = Number(process.env.OMK_STDIN_IDLE_MS || 50);
	return new Promise((resolve) => {
		let data = "";
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			process.stdin.off("data", onData);
			process.stdin.off("end", onEnd);
			process.stdin.off("error", onEnd);
			resolve(data.trim() || undefined);
		};
		const onData = (chunk: string | Buffer) => {
			data += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			// Once data starts flowing, wait for natural end (or a long idle).
			clearTimeout(timer);
			timer = setTimeout(finish, Math.max(idleMs * 20, 1000));
		};
		const onEnd = () => finish();
		let timer = setTimeout(finish, Number.isFinite(idleMs) ? Math.max(0, idleMs) : 50);
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", onData);
		process.stdin.on("end", onEnd);
		process.stdin.on("error", onEnd);
		process.stdin.resume();
	});
}

type AppMode = "interactive" | "print" | "json" | "rpc";

function hasPromptIntent(parsed: Args): boolean {
	return (
		parsed.print === true ||
		parsed.messages.length > 0 ||
		parsed.fileArgs.length > 0 ||
		parsed.mode === "json" ||
		parsed.mode === "rpc"
	);
}

/**
 * When stdin/stdout were detached from the TTY (some IDE hosts / wrappers),
 * rebind them to /dev/tty so InteractiveMode/ProcessTerminal can run.
 * No-op if already a TTY or /dev/tty is unavailable.
 */
function attachStdioToControllingTty(): boolean {
	if (process.stdin.isTTY && process.stdout.isTTY) return true;
	try {
		// Prefer reopening stdio FDs against the controlling terminal.
		// Socket-over-/dev/tty is enough for isTTY detection + raw mode shim.
		const fd = fs.openSync("/dev/tty", "r+");
		const sock = new net.Socket({ fd, readable: true, writable: true });
		Object.defineProperty(sock, "isTTY", { value: true, configurable: true });
		Object.defineProperty(sock, "isRaw", { value: false, writable: true, configurable: true });
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(sock as any).setRawMode = (mode: boolean) => {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(sock as any).isRaw = !!mode;
			return sock;
		};
		if (!process.stdin.isTTY) {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(process as any).stdin = sock;
		}
		if (!process.stdout.isTTY) {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			(process as any).stdout = sock;
		}
		return !!(process.stdin.isTTY && process.stdout.isTTY);
	} catch {
		return !!(process.stdin.isTTY && process.stdout.isTTY);
	}
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean, stdoutIsTTY: boolean = !!process.stdout.isTTY): AppMode {
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	// Explicit single-shot (-p / --print)
	if (parsed.print) {
		return "print";
	}
	// Bare `omk` (no prompt args) must open the TUI. Never fall into silent/empty print.
	if (!hasPromptIntent(parsed)) {
		return "interactive";
	}
	// Piped automation: non-tty stdin with a prompt → print mode
	if (!stdinIsTTY || !stdoutIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc" | "acp"> {
	return appMode === "json" ? "json" : "text";
}

async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Result from resolving a session argument */
type ResolvedSession =
	| { type: "path"; path: string } // Direct file path
	| { type: "local"; path: string } // Found in current project
	| { type: "global"; path: string; cwd: string } // Found in different project
	| { type: "not_found"; arg: string }; // Not found anywhere

/**
 * Resolve a session argument to a file path.
 * If it looks like a path, use as-is. Otherwise try to match as session ID prefix.
 */
async function findLocalSessionByExactId(
	sessionId: string,
	cwd: string,
	sessionDir?: string,
): Promise<{ type: "local"; path: string } | undefined> {
	const localSessions = await SessionManager.list(cwd, sessionDir);
	const localMatch = localSessions.find((s) => s.id === sessionId);
	return localMatch ? { type: "local", path: localMatch.path } : undefined;
}

async function resolveSessionPath(sessionArg: string, cwd: string, sessionDir?: string): Promise<ResolvedSession> {
	// If it looks like a file path, resolve it before handing it to the session manager.
	if (sessionArg.includes("/") || sessionArg.includes("\\") || sessionArg.endsWith(".jsonl")) {
		return { type: "path", path: resolvePath(sessionArg, cwd) };
	}

	// Try to match as session ID in current project first
	const localSessions = await SessionManager.list(cwd, sessionDir);
	const localMatch =
		localSessions.find((s) => s.id === sessionArg) ?? localSessions.find((s) => s.id.startsWith(sessionArg));

	if (localMatch) {
		return { type: "local", path: localMatch.path };
	}

	// Try global search across all projects
	const allSessions = await SessionManager.listAll(sessionDir);
	const globalMatch =
		allSessions.find((s) => s.id === sessionArg) ?? allSessions.find((s) => s.id.startsWith(sessionArg));

	if (globalMatch) {
		return { type: "global", path: globalMatch.path, cwd: globalMatch.cwd };
	}

	// Not found anywhere
	return { type: "not_found", arg: sessionArg };
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
		});
	});
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function validateSessionIdFlags(parsed: Args): void {
	if (parsed.sessionId === undefined) return;

	const conflictingFlags = [
		parsed.session ? "--session" : undefined,
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --session-id cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}

	try {
		assertValidSessionId(parsed.sessionId);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string, sessionId?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir, { id: sessionId });
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
	settingsManager: SettingsManager,
): Promise<SessionManager> {
	if (parsed.noSession || parsed.help || parsed.listModels !== undefined) {
		return SessionManager.inMemory(cwd);
	}

	if (parsed.fork) {
		if (parsed.sessionId) {
			const existingTarget = await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
			if (existingTarget) {
				console.error(chalk.red(`Session already exists with id '${parsed.sessionId}'`));
				process.exit(1);
			}
		}

		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, sessionDir, parsed.sessionId);

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.session) {
		const resolved = await resolveSessionPath(parsed.session, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return SessionManager.open(resolved.path, sessionDir);

			case "global": {
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
			}

			case "not_found":
				console.error(chalk.red(`No session found matching '${resolved.arg}'`));
				process.exit(1);
		}
	}

	if (parsed.resume) {
		const [{ selectSession }, { initTheme, stopThemeWatcher }, { createSessionMetadataLoaders }] = await Promise.all([
			import("./cli/session-picker.ts"),
			import("./modes/interactive/theme/theme.ts"),
			import("./modes/interactive/components/session-selector-loaders.ts"),
		]);
		initTheme(settingsManager.getTheme(), true);
		try {
			const selectedPath = await selectSession(...createSessionMetadataLoaders(cwd, sessionDir));
			if (!selectedPath) {
				console.log(chalk.dim("No session selected"));
				process.exit(0);
			}
			return SessionManager.open(selectedPath, sessionDir);
		} finally {
			stopThemeWatcher();
		}
	}

	if (parsed.continue) {
		return SessionManager.continueRecent(cwd, sessionDir);
	}

	if (parsed.sessionId) {
		const existingSession = await findLocalSessionByExactId(parsed.sessionId, cwd, sessionDir);
		if (existingSession) {
			return SessionManager.open(existingSession.path, sessionDir);
		}
	}

	return SessionManager.create(cwd, sessionDir, { id: parsed.sessionId });
}

function buildSessionOptions(
	parsed: Args,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRegistry: ModelRegistry,
	settingsManager: SettingsManager,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (parsed.model) {
		const resolved = resolveCliModel({
			cliProvider: parsed.provider,
			cliModel: parsed.model,
			modelRegistry,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			options.modelPinned = true;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!parsed.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRegistry.find(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			// Use thinking level from scoped model config if explicitly set
			if (!parsed.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
			}
		} else {
			options.model = scopedModels[0].model;
			// Use thinking level from first scoped model if explicitly set
			if (!parsed.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (parsed.thinking) {
		options.thinkingLevel = parsed.thinking;
	}

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// Tools
	if (parsed.noTools) {
		options.noTools = "all";
	} else if (parsed.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (parsed.tools) {
		options.tools = [...parsed.tools];
	}
	if (parsed.excludeTools) {
		options.excludeTools = [...parsed.excludeTools];
	}

	return { options, cliThinkingFromModel, diagnostics };
}

export interface MainOptions {
	extensionFactories?: ExtensionFactory[];
}

export async function main(args: string[], options?: MainOptions) {
	// Spec 053: read OMK_TRUST_PROJECT once, bind "1" to the startup project, and keep it from child processes.
	captureStartupProjectTrust(process.cwd());
	selectCoreRuntimeAtStartup(process.env, { onRollbackWarning: (msg) => console.error(`Warning: ${msg}`) });
	const initialization = runInitCli(args);
	if (initialization.handled) {
		process.exitCode = initialization.exitCode;
		return;
	}
	resetTimings();
	if (process.env.OMK_TIMING === "1") (await import("./core/debug-timing-hooks.ts")).installDebugTimingHooks();
	if (args.includes("--offline") || isTruthyEnvFlag(process.env.OMK_OFFLINE)) {
		process.env.OMK_OFFLINE = "1";
		process.env.OMK_SKIP_VERSION_CHECK = "1";
	}

	if (process.platform === "win32") {
		cleanupWindowsSelfUpdateQuarantine(getPackageDir());
	}

	if (isPackageDoctorCommand(args)) {
		const { runPackageDoctorCli } = await import("./commands/package-doctor-cli.ts");
		process.exitCode = (await runPackageDoctorCli(args)).exitCode;
		return;
	}

	if (isPackageCliCommand(args[0])) {
		const { handleConfigCommand, handlePackageCommand } = await import("./package-manager-cli.ts");
		if (await handlePackageCommand(args)) {
			return;
		}
		if (await handleConfigCommand(args)) {
			return;
		}
	}

	// Subcommand handlers load only for their own words, so `-p` workers skip them (spec 043).
	if (isQuotaCommand(args)) {
		const { handleCodexBarQuotaCommand } = await import("./codexbar-cli.ts");
		if (await handleCodexBarQuotaCommand(args)) {
			return;
		}
	}

	if (mayBeRunCommand(args)) {
		const [{ runCommand }, { createVerifiedRunAgentSession }] = await Promise.all([
			import("./commands/run-command.ts"),
			import("./core/verified-run-session.ts"),
		]);
		const outcome = await runCommand(args, { createSession: createVerifiedRunAgentSession });
		if (outcome.handled) {
			process.exitCode = outcome.exitCode;
			return;
		}
	}

	const { packageManifestDialect, ...parsed } = parseArgs(args);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");
	if (parsed.mode === "acp" && !parsed.help && !parsed.version) {
		const { runAcpMode } = await import("./modes/acp/acp-mode.ts");
		await runAcpMode(parsed);
		return;
	}
	let appMode = resolveAppMode(parsed, !!process.stdin.isTTY, !!process.stdout.isTTY);
	// Bare interactive launch: try to reclaim the controlling TTY when a host
	// detached stdio. Launcher may already have re-exec'd under `script`.
	if (appMode === "interactive" && !hasPromptIntent(parsed)) {
		if (!process.stdin.isTTY || !process.stdout.isTTY) {
			attachStdioToControllingTty();
		}
		// Do not hard-exit here — ProcessTerminal still works on many WSL/Windows
		// hosts even when Node's isTTY is false after a PTY re-exec race.
	}
	const shouldTakeOverStdout = appMode !== "interactive";
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}

	if (parsed.export) {
		let result: string;
		try {
			const { exportFromFile } = await import("./core/export-html/index.ts");
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	if (parsed.mode === "rpc" && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);
	validateSessionIdFlags(parsed);

	const modelContract =
		parsed.modelContractFile && !parsed.help
			? loadModelContractOrExit(resolvePath(parsed.modelContractFile))
			: undefined;

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(process.cwd());
	time("runMigrations");

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	applyGlobalHarnessFlagsToEnv(startupSettingsManager.getHarnessFlags());
	applyGlobalApexHarnessFlagsToEnv(startupSettingsManager.getGlobalSettings().harnessFlags);
	reportDiagnostics(collectSettingsDiagnostics(startupSettingsManager, "startup session lookup"));

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --session and --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const envSessionDir = process.env[ENV_SESSION_DIR];
	const sessionDir =
		(parsed.sessionDir ? normalizePath(parsed.sessionDir) : undefined) ??
		(envSessionDir ? expandTildePath(envSessionDir) : undefined) ??
		startupSettingsManager.getSessionDir();
	let sessionManager = await createSessionManager(parsed, cwd, sessionDir, startupSettingsManager);
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (appMode === "interactive") {
			const { promptForMissingSessionCwd } = await import("./cli/missing-session-cwd-prompt.ts");
			const selectedCwd = await promptForMissingSessionCwd(missingSessionCwdIssue, startupSettingsManager);
			if (!selectedCwd) {
				process.exit(0);
			}
			sessionManager = SessionManager.open(missingSessionCwdIssue.sessionFile!, sessionDir, selectedCwd);
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	if (parsed.name !== undefined) {
		const name = parsed.name.trim();
		if (!name) {
			console.error(chalk.red("Error: --name requires a non-empty value"));
			process.exit(1);
		}
		sessionManager.appendSessionInfo(name);
	}
	time("createSessionManager");

	const resolvedExtensionPaths = resolveCliPaths(cwd, parsed.extensions);
	const resolvedSkillPaths = resolveCliPaths(cwd, parsed.skills);
	const resolvedPromptTemplatePaths = resolveCliPaths(cwd, parsed.promptTemplates);
	const resolvedThemePaths = resolveCliPaths(cwd, parsed.themes);
	const authStorage = AuthStorage.create();
	// The trust prompt can only be shown before the TUI starts; later session switches withhold instead.
	const interactiveTrust = isInteractiveTrustSession(appMode, parsed);
	let canPromptForProjectTrust = interactiveTrust;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
	}) => {
		// Spec 053: a cloned repo's packages/extensions/shell settings load only once the project is trusted.
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const trustDiagnostics = await applyCliTrust(cwd, settingsManager, interactiveTrust, canPromptForProjectTrust);
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			authStorage,
			settingsManager,
			extensionFlagValues: parsed.unknownFlags,
			resourceLoaderOptions: {
				packageManifestDialect,
				additionalExtensionPaths: resolvedExtensionPaths,
				additionalSkillPaths: resolvedSkillPaths,
				additionalPromptTemplatePaths: resolvedPromptTemplatePaths,
				additionalThemePaths: resolvedThemePaths,
				noExtensions: parsed.noExtensions,
				noSkills: parsed.noSkills,
				noPromptTemplates: parsed.noPromptTemplates,
				noThemes: parsed.noThemes,
				noContextFiles: parsed.noContextFiles,
				systemPrompt: parsed.systemPrompt,
				appendSystemPrompt: parsed.appendSystemPrompt,
				extensionFactories: options?.extensionFactories,
			},
		});
		const { modelRegistry, resourceLoader } = services;
		// A discovered package extension that fails to load must not kill the process.
		// Any "error" diagnostic exits 1 below, and headless runs (subagents, review and
		// QA lanes) go through this same path — so one stale third-party package takes
		// down every spawned agent while the interactive session looks healthy. Only an
		// extension the user asked for by hand (-e/--extension) stays fatal.
		const diagnostics: AgentSessionRuntimeDiagnostic[] = [
			...trustDiagnostics,
			...services.diagnostics,
			...collectSettingsDiagnostics(settingsManager, "runtime creation"),
			...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
				type: isExplicitExtensionDiagnostic(path, resolvedExtensionPaths)
					? ("error" as const)
					: ("warning" as const),
				message: withAllowScriptsHint(`Failed to load extension "${path}": ${error}`),
			})),
		];

		const modelPatterns = parsed.models ?? settingsManager.getEnabledModels();
		const scopedModels =
			modelPatterns && modelPatterns.length > 0 ? await resolveModelScope(modelPatterns, modelRegistry) : [];
		const {
			options: sessionOptions,
			cliThinkingFromModel,
			diagnostics: sessionOptionDiagnostics,
		} = buildSessionOptions(
			parsed,
			scopedModels,
			sessionManager.buildSessionContext().messages.length > 0,
			modelRegistry,
			settingsManager,
		);
		diagnostics.push(...sessionOptionDiagnostics);

		if (parsed.apiKey) {
			if (!sessionOptions.model) {
				diagnostics.push({
					type: "error",
					message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
				});
			} else {
				authStorage.setRuntimeApiKey(sessionOptions.model.provider, parsed.apiKey);
			}
		}

		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			model: sessionOptions.model,
			modelContract,
			thinkingLevel: sessionOptions.thinkingLevel,
			scopedModels: sessionOptions.scopedModels,
			modelPinned: sessionOptions.modelPinned,
			tools: sessionOptions.tools,
			excludeTools: sessionOptions.excludeTools,
			noTools: sessionOptions.noTools,
			customTools: sessionOptions.customTools,
			// Without explicit scope, CLI routing would apply empty read/write roots to every prompt.
			domainRoutingPrompt: parsed.scopeHints ? parsed.messages.join("\n") : undefined,
			domainScopeHints: parsed.scopeHints,
		});
		const cliThinkingOverride = parsed.thinking !== undefined || cliThinkingFromModel;
		if (created.session.model && cliThinkingOverride) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
		}
		// Connect configured MCP servers so their tools reach the model in every CLI
		// mode and on every session switch. No configuration returns at once; a server
		// that fails to start is a warning, never fatal. Help/list-models never spawn.
		if (!parsed.help && parsed.listModels === undefined) {
			diagnostics.push(...(await attachSessionTransports(created.session)));
		}

		return {
			...created,
			services,
			diagnostics,
		};
	};
	time("createRuntime");
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: sessionManager.getCwd(),
		agentDir,
		sessionManager,
	});
	canPromptForProjectTrust = false;
	time("createAgentSessionRuntime");
	const { services, session, modelFallbackMessage } = runtime;
	const { settingsManager, modelRegistry, resourceLoader } = services;
	scheduleHttpDispatcher(settingsManager.getHttpIdleTimeoutMs());

	if (parsed.help) {
		const extensionFlags = resourceLoader
			.getExtensions()
			.extensions.flatMap((extension) => Array.from(extension.flags.values()));
		printHelp(extensionFlags);
		process.exit(0);
	}

	if (parsed.listModels !== undefined) {
		const { listModels } = await import("./cli/list-models.ts");
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(modelRegistry, searchPattern);
		process.exit(0);
	}

	// Read piped stdin content (if any) - skip for RPC mode which uses stdin for JSON-RPC.
	// Also skip on bare interactive launches so a stuck/non-tty stdin cannot force print mode.
	let stdinContent: string | undefined;
	if (appMode !== "rpc" && !(appMode === "interactive" && !hasPromptIntent(parsed))) {
		stdinContent = await readPipedStdin();
		if (stdinContent !== undefined && appMode === "interactive") {
			appMode = "print";
		}
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(
		parsed,
		settingsManager.getImageAutoResize(),
		stdinContent,
	);
	time("prepareInitialMessage");
	// Print/json defer theme loading: headless output renders no TUI chrome, so the
	// theme only loads if an extension reads ctx.ui.theme (the proxy initializes it
	// lazily with the configured theme). Interactive and RPC initialize eagerly.
	const { initTheme, setLazyThemeName } = await import("./modes/interactive/theme/theme.ts");
	if (appMode === "interactive" || appMode === "rpc") {
		initTheme(settingsManager.getTheme(), appMode === "interactive");
		time("initTheme");
	} else {
		setLazyThemeName(settingsManager.getTheme());
	}

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	time("resolveModelScope");
	reportDiagnostics(runtime.diagnostics);
	if (runtime.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && !session.model) {
		console.error(chalk.red(formatNoModelsAvailableMessage()));
		process.exit(1);
	}

	const startupBenchmark = isTruthyEnvFlag(process.env.OMK_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: OMK_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}

	if (appMode === "rpc") {
		printTimings();
		const { runRpcMode } = await import("./modes/rpc/rpc-mode.ts");
		await runRpcMode(runtime);
	} else if (appMode === "interactive") {
		const [{ InteractiveMode }, { stopThemeWatcher }] = await Promise.all([
			import("./modes/interactive/interactive-mode.ts"),
			import("./modes/interactive/theme/theme.ts"),
		]);
		const interactiveMode = new InteractiveMode(runtime, {
			migratedProviders,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			printTimings();
			interactiveMode.stop();
			stopThemeWatcher();
			await session.close().catch(() => undefined);
			for (const stream of [process.stdout, process.stderr]) {
				if (stream.writableLength > 0) await new Promise<void>((resolve) => stream.once("drain", resolve));
			}
			process.exit(0);
		}

		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtime, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		restoreStdout();
		settlePrintModeExit(exitCode);
		return;
	}
}
