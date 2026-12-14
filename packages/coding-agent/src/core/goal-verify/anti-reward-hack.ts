import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DiffAuditMetrics } from "../harness-loop/stall-evaluator.ts";
import { scanSourceForAudit } from "./anti-reward-scanners.ts";
import { detectSourceLanguage } from "./ast-lexer.ts";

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

/** Collect HEAD vs working-tree diffs (including untracked non-ignored files) and run AST audit. */
export function auditGitWorkspaceForRewardHacking(cwd: string): DiffAuditReport {
	const changedSet = new Set<string>();
	try {
		const tracked = execFileSync("git", ["diff", "--name-only", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		for (const line of tracked.split("\n")) {
			if (line.trim()) changedSet.add(line.trim());
		}
		const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		for (const line of untracked.split("\n")) {
			if (line.trim()) changedSet.add(line.trim());
		}
	} catch {
		return auditFileDiffsForRewardHacking([]);
	}

	const pairs: FileDiffPair[] = [];
	for (const rel of changedSet) {
		if (!detectSourceLanguage(rel)) continue;
		let before = "";
		try {
			before = execFileSync("git", ["show", `HEAD:${rel}`], {
				cwd,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 5_000,
			});
		} catch {
			before = "";
		}
		const abs = join(cwd, rel);
		const after = existsSync(abs) ? readFileSync(abs, "utf8") : "";
		pairs.push({ path: rel, before, after });
	}
	return auditFileDiffsForRewardHacking(pairs);
}
