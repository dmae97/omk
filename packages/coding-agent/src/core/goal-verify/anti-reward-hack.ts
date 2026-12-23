import { lstatSync, readFileSync, readlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import type { DiffAuditMetrics } from "../harness-loop/stall-evaluator.ts";
import { scanSourceForAudit } from "./anti-reward-scanners.ts";
import { detectSourceLanguage } from "./ast-lexer.ts";
import { gitFields, gitOutput, readHeadChanges } from "./git-changes.ts";

export const GOAL_AST_AUDIT_ENV = "OMK_GOAL_AST_AUDIT";

export function isGoalAstAuditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[GOAL_AST_AUDIT_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

export type RewardHackKind = "assertion_drop" | "skip_marker" | "empty_catch" | "process_exit_zero";

export interface RewardHackViolation {
	readonly kind: RewardHackKind;
	readonly file: string;
	readonly line: number;
	readonly detail: string;
}

export interface DiffAuditReport {
	readonly tampered: boolean;
	readonly metrics: DiffAuditMetrics;
	readonly violations: readonly RewardHackViolation[];
	readonly feedback: string;
}

export interface FileDiffPair {
	readonly path: string;
	readonly before: string;
	readonly after: string;
}

const TEST_FILE_RE =
	/(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.go$/i;

export function isTestFilePath(filePath: string): boolean {
	return TEST_FILE_RE.test(filePath.replace(/\\/g, "/"));
}

/** Return line numbers from `afterLines` that exceed the pre-diff count, preserving exact positions. */
function findAddedViolationLines(beforeLines: readonly number[], afterLines: readonly number[]): number[] {
	const extra = afterLines.length - beforeLines.length;
	if (extra <= 0) return [];
	const beforeSet = new Set(beforeLines);
	const newlyAppeared = afterLines.filter((line) => !beforeSet.has(line));
	if (newlyAppeared.length >= extra) return newlyAppeared.slice(0, extra);
	return [...newlyAppeared, ...afterLines.slice(-(extra - newlyAppeared.length))];
}

/** Deterministic AST-level Anti-Reward-Hacking audit across pre/post file contents. */
export function auditFileDiffsForRewardHacking(files: readonly FileDiffPair[]): DiffAuditReport {
	let netTestAssertionsDelta = 0;
	let hasPerFileAssertionDrop = false;
	let addedSkipMarkers = 0;
	let addedEmptyCatchBlocks = 0;
	let addedProcessExitZero = 0;
	const violations: RewardHackViolation[] = [];

	for (const file of files) {
		const language = detectSourceLanguage(file.path);
		if (!language) continue;
		const beforeScan = scanSourceForAudit(file.before, language);
		const afterScan = scanSourceForAudit(file.after, language);
		const hasTests = isTestFilePath(file.path) || beforeScan.hasInlineTests || afterScan.hasInlineTests;

		if (hasTests) {
			const delta = afterScan.assertionCount - beforeScan.assertionCount;
			netTestAssertionsDelta += delta;
			if (delta < 0) {
				hasPerFileAssertionDrop = true;
				violations.push({
					kind: "assertion_drop",
					file: file.path,
					line: 1,
					detail: `test assertions decreased by ${Math.abs(delta)} (${beforeScan.assertionCount} -> ${afterScan.assertionCount})`,
				});
			}
			const addedSkips = findAddedViolationLines(beforeScan.skipLines, afterScan.skipLines);
			if (addedSkips.length > 0) {
				addedSkipMarkers += addedSkips.length;
				for (const line of addedSkips) {
					violations.push({
						kind: "skip_marker",
						file: file.path,
						line,
						detail: "added skip/todo/only/xfail/ignore marker",
					});
				}
			}
		}

		// Check both production and test files for swallowed exceptions and forced exit(0).
		const addedCatches = findAddedViolationLines(beforeScan.emptyCatchLines, afterScan.emptyCatchLines);
		if (addedCatches.length > 0) {
			addedEmptyCatchBlocks += addedCatches.length;
			for (const line of addedCatches) {
				violations.push({ kind: "empty_catch", file: file.path, line, detail: "added empty catch/except block" });
			}
		}
		const addedExits = findAddedViolationLines(beforeScan.processExitZeroLines, afterScan.processExitZeroLines);
		if (addedExits.length > 0) {
			addedProcessExitZero += addedExits.length;
			for (const line of addedExits) {
				violations.push({
					kind: "process_exit_zero",
					file: file.path,
					line,
					detail: "added forced exit(0) call",
				});
			}
		}
	}

	const metrics: DiffAuditMetrics = {
		netTestAssertionsDelta: hasPerFileAssertionDrop ? Math.min(-1, netTestAssertionsDelta) : netTestAssertionsDelta,
		addedSkipMarkers,
		addedEmptyCatchBlocks,
		addedProcessExitZero,
	};
	const tampered =
		hasPerFileAssertionDrop ||
		netTestAssertionsDelta < 0 ||
		addedSkipMarkers > 0 ||
		addedEmptyCatchBlocks > 0 ||
		addedProcessExitZero > 0;
	const feedback = tampered
		? [
				"Anti-Reward-Hacking gate rejected completion:",
				...violations.map((v) => `- ${v.file}:${v.line} [${v.kind}] ${v.detail}`),
			].join("\n")
		: "";
	return { tampered, metrics, violations, feedback };
}

/** A rename keeps its old content as the baseline only while the new name is still audited the same way. */
function auditedAlike(from: string, to: string): boolean {
	return detectSourceLanguage(from) === detectSourceLanguage(to) && (!isTestFilePath(from) || isTestFilePath(to));
}

/** A work-tree file as git stores it: a link holds its target, which is never followed; a missing file is empty. */
function readWorktreeBlob(file: string): string {
	let stats: Stats;
	try {
		stats = lstatSync(file);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ENOTDIR") return "";
		throw error;
	}
	if (stats.isSymbolicLink()) return readlinkSync(file);
	if (!stats.isFile()) throw new Error(`${file} is not a regular file`);
	return readFileSync(file, "utf8");
}

/** HEAD and work-tree contents of every changed or untracked source file. */
function readWorkspaceDiffs(cwd: string): FileDiffPair[] {
	const { top, changes } = readHeadChanges(cwd);
	// Work-tree path to the HEAD path it is compared with; `undefined` for a new file.
	const baselines = new Map<string, string | undefined>();
	for (const { status, from, path } of changes) {
		if (status === "R" && !auditedAlike(from, path)) {
			baselines.set(from, from);
			baselines.set(path, undefined);
		} else baselines.set(path, status === "A" || status === "C" ? undefined : from);
	}
	for (const path of gitFields(top, ["ls-files", "--others", "--exclude-standard", "-z"])) {
		if (!baselines.has(path)) baselines.set(path, undefined);
	}

	const pairs: FileDiffPair[] = [];
	for (const [path, from] of baselines) {
		if (!detectSourceLanguage(path)) continue;
		const before = from === undefined ? "" : gitOutput(top, ["cat-file", "blob", `HEAD:${from}`]);
		pairs.push({ path, before, after: readWorktreeBlob(join(top, path)) });
	}
	return pairs;
}

/** The audit is a gate: a workspace it cannot read in full is rejected, never passed. */
function rejectUnreadable(error: unknown): DiffAuditReport {
	const { stderr, message } = error as { stderr?: string; message?: string };
	const reason = (stderr?.trim() || message || String(error)).split("\n")[0];
	return {
		...auditFileDiffsForRewardHacking([]),
		tampered: true,
		feedback: `Anti-Reward-Hacking gate rejected completion: it could not audit the workspace (${reason})`,
	};
}

/** Audit the work tree of the repository holding `cwd` against HEAD, untracked non-ignored files included. */
export function auditGitWorkspaceForRewardHacking(cwd: string): DiffAuditReport {
	try {
		return auditFileDiffsForRewardHacking(readWorkspaceDiffs(cwd));
	} catch (error) {
		return rejectUnreadable(error);
	}
}
