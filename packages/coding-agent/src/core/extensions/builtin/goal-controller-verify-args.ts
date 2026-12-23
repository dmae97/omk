import { DurableGoalError, type DurableGoalSnapshot } from "../../durable-goal.ts";
import type { GoalAcceptance, GoalCheckOutcome } from "../../goal-acceptance.ts";
import { type LockedPathSnapshot, snapshotLockedPaths } from "../../goal-locks.ts";
import { type OutputArtifact, summarizeArtifact } from "../../goal-output-recall.ts";
import type { RecallAccessTracker } from "../../goal-output-recall-access.ts";
import * as recallEvidence from "../../goal-output-recall-evidence.ts";
import { inferVerifyConfig } from "../../goal-verify/autoconfig-two-stage.ts";
import type { ExtensionCommandContext, ExtensionContext } from "../types.ts";
import { evaluateCommandGate, getAssumeYesConfirmPolicies } from "./command-safety-gate.ts";
import { parseRequiredToolsDeclaration, type RequiredToolsDeclaration } from "./goal-controller-required-tools.ts";
import { displayError } from "./goal-controller-text.ts";

export interface VerifyCommandArgs extends RequiredToolsDeclaration {
	readonly force: boolean;
	readonly reuse: boolean;
	/** `--auto`: infer the verification command from `package.json`, `pyproject.toml`, or `Cargo.toml`. */
	readonly auto: boolean;
	/** `--lock <path>`: files that must not change before the check passes. */
	readonly locks: readonly string[];
	/** `--lock-tests`: lock the workspace's test files and root package.json. */
	readonly lockTests: boolean;
}

const LEADING_FLAG = /^--(force|rerun|reuse|auto|lock-tests|lock\s+(\S+))(?:\s+|$)/;

/**
 * Split `/goal verify` flags off the acceptance command text. Only flags before the command are read,
 * so a command's own `--force`, `--reuse` or `--lock` stays as typed.
 */
export function parseVerifyCommandText(text: string): VerifyCommandArgs {
	let rest = text.slice("verify".length).trim();
	const flags = new Set<string>();
	const locks: string[] = [];
	let tools: readonly string[] = [];
	for (;;) {
		const match = LEADING_FLAG.exec(rest);
		if (match) {
			if (match[2] === undefined) flags.add(match[1]!);
			else locks.push(match[2]);
			rest = rest.slice(match[0].length);
			continue;
		}
		// `--requires` may sit between the other flags; it is read once.
		const declared = tools.length === 0 ? parseRequiredToolsDeclaration(rest) : undefined;
		if (!declared?.tools.length) break;
		({ command: rest, tools } = declared);
	}
	const command = rest.trim();
	const force = flags.has("force") || flags.has("rerun");
	const reuse = flags.has("reuse");
	const auto = flags.has("auto");
	const lockTests = flags.has("lock-tests");
	if ((lockTests || locks.length > 0) && command.length === 0 && !auto) {
		throw new DurableGoalError("invalid-input", "--lock and --lock-tests need the acceptance command");
	}
	if (tools.length > 0 && command.length === 0) {
		throw new DurableGoalError("invalid-input", "--requires needs the acceptance command");
	}
	return { command, tools, force, reuse, auto, locks, lockTests };
}

/** Resolve explicit command text, or infer a Zero-Config command when `--auto` is passed. */
export function resolveVerifyCommand(args: VerifyCommandArgs, cwd: string): string {
	if (args.command.length > 0 || !args.auto) return args.command;
	const inferred = inferVerifyConfig(cwd);
	if (!inferred) {
		throw new DurableGoalError(
			"invalid-input",
			"--auto could not infer a verify command from package.json, pyproject.toml, or Cargo.toml",
		);
	}
	return inferred.stage2Command;
}

/** Hash the files the lock flags name, or `undefined` without lock flags. */
export function lockSnapshotFor(args: VerifyCommandArgs, cwd: string): LockedPathSnapshot | undefined {
	if (!args.lockTests && args.locks.length === 0) return undefined;
	let locked: LockedPathSnapshot;
	try {
		locked = snapshotLockedPaths(cwd, args.locks, args.lockTests);
	} catch (error) {
		throw new DurableGoalError("invalid-input", `could not lock paths: ${displayError(error)}`);
	}
	if (locked.size === 0) throw new DurableGoalError("invalid-input", "--lock matched no files");
	return locked;
}

/** Opt-in reuse: skip only when the passing receipt in this generation matches the workspace. */
export function shouldReuseVerifiedCheck(
	acceptance: GoalAcceptance,
	goal: DurableGoalSnapshot,
	cwd: string,
	args: VerifyCommandArgs,
): boolean {
	return args.reuse && !args.force && args.command.length === 0 && acceptance.acceptanceGap(goal, cwd) === undefined;
}

export function acceptanceReuseMessage(renderedGoal: string): string {
	return `${renderedGoal}\ngoal: acceptance already verified for this workspace state; skipping the check. /goal verify --force runs it again.`;
}

export async function assertVerifyCommandSafe(
	command: string,
	ctx: Pick<ExtensionCommandContext, "hasUI" | "ui">,
): Promise<void> {
	const denial = await evaluateCommandGate(command, {
		hasUI: ctx.hasUI,
		...(ctx.hasUI ? { confirm: (message: string) => ctx.ui.confirm("Command safety", message) } : {}),
		...getAssumeYesConfirmPolicies(),
	});
	if (denial?.deny) {
		throw new DurableGoalError("invalid-input", `command safety blocked the acceptance check: ${denial.reason}`);
	}
}

export function buildVerificationEntry(
	outcome: GoalCheckOutcome,
	trigger: "command" | "turn",
	artifact: OutputArtifact | undefined,
	recall: ReturnType<RecallAccessTracker["take"]>,
	ctx: ExtensionContext,
): Record<string, unknown> {
	const { result } = outcome;
	return {
		goalId: outcome.goal.ref.id,
		goalRevision: outcome.goal.ref.revision,
		receiptId: result.receiptId,
		digest: result.digest,
		status: result.status,
		exitCode: result.exitCode,
		passed: result.passed,
		trigger,
		...(artifact !== undefined ? { outputArtifact: summarizeArtifact(artifact) } : {}),
		...(recall !== undefined ? { priorRecall: recall } : {}),
		...recallEvidence.evidenceReportField(ctx),
	};
}
