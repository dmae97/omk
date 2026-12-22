import { type AgentTool, ToolTerminalError } from "omk-agent-core";
import { type Static, Type } from "typebox";
import { getShellEnv } from "../../utils/shell.ts";
import { DEFAULT_BUILTIN_TOOL_TIMEOUTS } from "../agent-tool-settings.ts";
import { classifyShellCommand } from "../command-safety.ts";
import { isTieredCompactionEnabled } from "../compaction/tiered-compaction-flag.ts";
import { isDefaultOnEnvFlag } from "../env-flag.ts";
import { isCommandSafetyDisabled } from "../extensions/builtin/command-safety-gate.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import { HARNESS_PARETO_DEFAULTS } from "../harness-loop/defaults.ts";
import { assertLoadoutAccess, type LoadoutAccessGuard } from "../loadout-access-policy.ts";
import { assertPlanReadOnlyAllowsTool, isPlanReadOnlyActive } from "../plan-host-boundary.ts";
import {
	bashBudgetTimeoutMessage,
	getActiveRemainingBudget,
	resolveBashTimeoutForBudget,
} from "../remaining-budget.ts";
import {
	type BashSandboxPreflight,
	createLocalBashOperations,
	type LocalBashOperationsOptions,
} from "./bash-local-operations.ts";
import type { BashOperations } from "./bash-operations.ts";
import { formatBashOutput } from "./bash-output.ts";
import { logBashOutput } from "./bash-output-observe.ts";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { filterRtkOutput, shouldFilterRtkOutput } from "./rtk-output.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult } from "./truncate.ts";

const BASH_TIMEOUT_DESCRIPTION = `Timeout in seconds. Defaults to ${DEFAULT_BUILTIN_TOOL_TIMEOUTS.bash / 1000}s and the command is terminated at that bound, so raise it for long work such as large downloads, builds, or training runs.`;

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	// The stated default must track the runtime one; see bash-timeout-disclosure.test.ts.
	timeout: Type.Optional(Type.Number({ description: BASH_TIMEOUT_DESCRIPTION })),
});

export type BashToolInput = Static<typeof bashSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	outputFilter?: OutputSnapshot["outputFilter"];
}

export type { BashOperations };
export { type BashSandboxPreflight, createLocalBashOperations, type LocalBashOperationsOptions };

export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;

const SESSION_ENV_KEYS = ["SESSION_ID", "SESSION_FILE", "PROVIDER", "MODEL", "REASONING_LEVEL"] as const;

function resolveSpawnContext(
	command: string,
	cwd: string,
	spawnHook: BashSpawnHook | undefined,
	exposeSessionEnvironment: boolean,
	ctx: ExtensionContext | undefined,
): BashSpawnContext {
	const env = { ...getShellEnv() };
	// Anti-spoof: strip both metadata namespaces even when exposure is disabled.
	for (const key of SESSION_ENV_KEYS) {
		delete env[`OMK_${key}`];
		delete env[`PI_${key}`];
	}
	if (exposeSessionEnvironment && ctx?.sessionManager) {
		const model = ctx.model;
		const metadata = {
			SESSION_ID: ctx.sessionManager.getSessionId(),
			SESSION_FILE: ctx.sessionManager.getSessionFile() || undefined,
			PROVIDER: model?.provider,
			MODEL: model?.id,
			REASONING_LEVEL: ctx.thinkingLevel || undefined,
		};
		for (const key of SESSION_ENV_KEYS) {
			const value = metadata[key];
			if (value === undefined) continue;
			env[`OMK_${key}`] = value;
			env[`PI_${key}`] = value;
		}
	}
	const baseContext: BashSpawnContext = { command, cwd, env };
	return spawnHook ? spawnHook(baseContext) : baseContext;
}

export interface BashToolOptions {
	/** Custom operations for command execution. Default: local shell */
	operations?: BashOperations;
	/** Command prefix prepended to every command (for example shell setup commands) */
	commandPrefix?: string;
	/** Optional explicit shell path from settings */
	shellPath?: string;
	/** Expose current session metadata as OMK_* and legacy PI_* environment variables. Default: true */
	exposeSessionEnvironment?: boolean;
	/** Trusted sandbox policy for local shell execution */
	sandboxPolicy?: BashSandboxPreflight;
	loadoutAccessGuard?: LoadoutAccessGuard;
	/** Hook to adjust command, cwd, or env before execution */
	spawnHook?: BashSpawnHook;
}

const BASH_UPDATE_THROTTLE_MS = 100;

type BashRenderState = {
	startedAt: number | undefined;
	endedAt: number | undefined;
	interval: NodeJS.Timeout | undefined;
};

export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, BashRenderState> {
	const ops =
		options?.operations ??
		createLocalBashOperations({ shellPath: options?.shellPath, sandboxPolicy: options?.sandboxPolicy });
	const commandPrefix = options?.commandPrefix;
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	return {
		name: "bash",
		label: "bash",
		description: `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds. OMK_RTK_OUTPUT=1 enables bounded RTK filtering for recognized successful Vitest/TypeScript checks, with raw output retained.`,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: exposeSessionEnvironment
			? ["Inspect PI_* environment variables for current model and session details."]
			: undefined,
		parameters: bashSchema,
		async execute(
			_toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
			ctx?,
		) {
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${command}` : command;
			const spawnContext = resolveSpawnContext(resolvedCommand, cwd, spawnHook, exposeSessionEnvironment, ctx);
			assertLoadoutAccess(options?.loadoutAccessGuard, {
				operation: "execute",
				toolName: "bash",
				command: spawnContext.command,
			});

			// Safety floor: re-classify the EFFECTIVE command after commandPrefix/spawnHook.
			// Skipped entirely in YOLO mode (env contract in isCommandSafetyDisabled).
			const planSessionId = ctx?.sessionManager?.getSessionId?.();
			const planReadOnly = isPlanReadOnlyActive(planSessionId);
			if (planReadOnly) {
				assertPlanReadOnlyAllowsTool(planSessionId, {
					toolName: "bash",
					source: "shell",
					args: { command: spawnContext.command },
				});
			}
			if (!isCommandSafetyDisabled()) {
				const effectiveVerdict = classifyShellCommand(spawnContext.command);
				if (effectiveVerdict.risk === "block") {
					throw new Error(`command-safety: blocked\n[${effectiveVerdict.rule}] ${effectiveVerdict.reason}`);
				}
			}

			// Spec 113: read per call; default off (byte-identical to tail-only output).
			const output = new OutputAccumulator({
				tempFilePrefix: "omk-bash",
				headTail: isDefaultOnEnvFlag(process.env.OMK_EXEC_TRUNCATE_MIDDLE),
			});
			const resultMaxBytes = isTieredCompactionEnabled()
				? HARNESS_PARETO_DEFAULTS.SHELL_RESULT_MAX_BYTES
				: undefined;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = Number.NEGATIVE_INFINITY;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = performance.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						fullOutputPath: snapshot.fullOutputPath,
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (performance.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async (exitCode?: number | null) => {
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				const whole = output.snapshot({ persistIfTruncated: true });
				const filter = exitCode !== undefined && shouldFilterRtkOutput(spawnContext.command, whole, exitCode);
				const snapshot = output.snapshot(
					filter ? { persist: true } : { persistIfTruncated: true, maxBytes: resultMaxBytes },
				);
				await output.closeTempFile();
				// Run log only (no-op without OMK_RUN_LOG_DIR); numbers only, never throws.
				logBashOutput(snapshot.truncation, ctx);
				if (!filter) return snapshot;
				const filtered = await filterRtkOutput(spawnContext.command, snapshot, signal);
				return filtered.outputFilter?.status === "fallback" && resultMaxBytes !== undefined
					? output.snapshot({ maxBytes: resultMaxBytes })
					: filtered;
			};

			const formatOutput = (snapshot: Awaited<ReturnType<typeof finishOutput>>, emptyText = "(no output)") =>
				formatBashOutput(snapshot, output.getLastLineBytes(), emptyText);

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;

			// Read-only: the clock is started at run start (spec 036), never lazily here.
			const { effectiveTimeoutSec, clamp } = resolveBashTimeoutForBudget(timeout, getActiveRemainingBudget());

			try {
				let exitCode: number | null;
				let exitSignal: NodeJS.Signals | null | undefined;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout: effectiveTimeoutSec,
						readOnly: planReadOnly,
						env: spawnContext.env,
					});
					exitCode = result.exitCode;
					exitSignal = result.signal;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new ToolTerminalError("aborted", appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						// Prefer the executor's reported seconds (timeout:N) so mocks and
						// local spawn agree; decorate only when the budget actually clamped.
						const [, timeoutSecsRaw] = err.message.split(":");
						const timedOutSec = Number(timeoutSecsRaw);
						const secs = Number.isFinite(timedOutSec) && timedOutSec > 0 ? timedOutSec : effectiveTimeoutSec;
						const status =
							clamp?.clamped === true
								? bashBudgetTimeoutMessage({ ...clamp, timeoutSec: secs ?? clamp.timeoutSec })
								: `Command timed out after ${secs} seconds`;
						throw new ToolTerminalError("timeout", appendStatus(text, status));
					}
					throw err;
				}

				const snapshot = await finishOutput(exitCode);
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode !== 0 && exitCode !== null) {
					throw new Error(appendStatus(outputText, `Command exited with code ${exitCode}`));
				}
				if (exitCode === null && exitSignal) {
					// A signal death (OOM killer, resource governor, user) is a failure, not a silent success.
					const hint = exitSignal === "SIGKILL" ? " (possibly killed for running out of memory)" : "";
					throw new Error(appendStatus(outputText, `Command terminated by signal ${exitSignal}${hint}`));
				}
				return { content: [{ type: "text", text: outputText }], details };
			} finally {
				clearUpdateTimer();
			}
		},
	};
}

export function createBashTool(cwd: string, options?: BashToolOptions): AgentTool<typeof bashSchema> {
	return wrapToolDefinition(createBashToolDefinition(cwd, options));
}
