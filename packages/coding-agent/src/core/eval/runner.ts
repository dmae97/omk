import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
	assertEval,
	EVAL_REPORT_SCHEMA,
	type EvalCommandSpec,
	type EvalRunReport,
	type EvalSplitFilter,
	type EvalSplitSummary,
	type EvalSuiteManifest,
	type EvalTaskOutcome,
	type EvalTaskSpec,
	isRecord,
	parseEvalSuiteManifest,
} from "./types.ts";

export const DEFAULT_TASK_TIMEOUT_MS = 30_000;
const WORKDIR_PATTERN = /\$\{WORKDIR\}/g;

export interface LoadedEvalSuite {
	readonly manifest: EvalSuiteManifest;
	readonly suiteDigest: string;
	readonly manifestDir: string;
}

export interface RunEvalSuiteOptions extends LoadedEvalSuite {
	readonly splitFilter?: EvalSplitFilter;
	readonly label?: string;
	readonly cwd?: string;
}

interface ExecResult {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	readonly error?: string;
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const isErrno = (err: unknown, code: string): boolean => err instanceof Error && "code" in err && err.code === code;
const nonNegFinite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function isInsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function loadEvalSuite(manifestPath: string): LoadedEvalSuite {
	const resolvedPath = resolve(manifestPath);
	const rawBytes = fs.readFileSync(resolvedPath);
	return {
		manifest: parseEvalSuiteManifest(rawBytes.toString("utf8")),
		suiteDigest: sha256(rawBytes),
		manifestDir: dirname(resolvedPath),
	};
}

function getGitHead(cwd: string): string | null {
	const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", timeout: 5_000, shell: false });
	return res.status === 0 ? (res.stdout ?? "").trim() || null : null;
}

function snapshotLockedPath(workdir: string, relPath: string): string {
	const parts = relPath.split("/").filter(Boolean);
	let current = workdir;
	for (let i = 0; i < parts.length - 1; i++) {
		current = join(current, parts[i]);
		const ancestor = fs.lstatSync(current, { throwIfNoEntry: false });
		if (!ancestor) return "missing";
		if (ancestor.isSymbolicLink()) return "symlink-ancestor";
		if (!ancestor.isDirectory()) return "non-dir-ancestor";
	}
	const fullPath = join(workdir, relPath);
	const stat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
	if (!stat) return "missing";
	if (stat.isSymbolicLink()) return `symlink:${sha256(fs.readlinkSync(fullPath))}`;
	if (stat.isFile()) return `file:${sha256(fs.readFileSync(fullPath))}`;
	if (!stat.isDirectory()) return `other:${stat.mode}`;
	const entries = fs
		.readdirSync(fullPath)
		.sort()
		.map((name) => `${name}=${snapshotLockedPath(workdir, `${relPath}/${name}`)}`);
	return `dir:${sha256(entries.join("\n"))}`;
}

function execSpec(spec: EvalCommandSpec, workdir: string, defaultTimeoutMs: number): ExecResult {
	const argv = spec.argv.map((arg) => arg.replace(WORKDIR_PATTERN, () => workdir));
	const cmdCwd = spec.cwd ? resolve(workdir, spec.cwd) : workdir;
	assertEval(isInsideRoot(workdir, cmdCwd), `command cwd escapes workdir: ${spec.cwd}`);
	const res = spawnSync(argv[0], argv.slice(1), {
		cwd: cmdCwd,
		env: spec.env ? { ...process.env, ...spec.env } : process.env,
		timeout: spec.timeoutMs ?? defaultTimeoutMs,
		encoding: "utf8",
		shell: false,
	});
	return {
		exitCode: res.status,
		stdout: res.stdout ?? "",
		stderr: res.stderr ?? "",
		timedOut: isErrno(res.error, "ETIMEDOUT"),
		error: res.error?.message,
	};
}

function extractTokensFromText(text: string): number | null {
	for (const raw of text.split(/\r?\n/).reverse()) {
		const line = raw.trim();
		if (!line.startsWith("{") || !line.endsWith("}")) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		const direct = nonNegFinite(parsed.omk_eval_tokens) ?? nonNegFinite(parsed.totalTokens);
		if (direct !== null) return direct;
		const usage = parsed.usage;
		if (!isRecord(usage)) continue;
		const usageTotal = nonNegFinite(usage.totalTokens);
		if (usageTotal !== null) return usageTotal;
		const input = nonNegFinite(usage.input);
		if (input !== null) {
			return (
				input +
				(nonNegFinite(usage.output) ?? 0) +
				(nonNegFinite(usage.cacheRead) ?? 0) +
				(nonNegFinite(usage.cacheWrite) ?? 0)
			);
		}
	}
	return null;
}

function runSingleTask(task: EvalTaskSpec, manifestDir: string): EvalTaskOutcome {
	const workdir = fs.mkdtempSync(join(tmpdir(), "omk-eval-"));
	const timeoutMs = task.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
	const base = { id: task.id, split: task.split };
	try {
		if (task.workdir !== undefined) {
			const realRoot = fs.realpathSync(manifestDir);
			const srcDir = resolve(manifestDir, task.workdir);
			const realSrc = fs.realpathSync(srcDir);
			assertEval(
				isInsideRoot(realRoot, realSrc) && fs.statSync(realSrc).isDirectory(),
				`invalid workdir: ${task.workdir}`,
			);
			fs.cpSync(realSrc, workdir, {
				recursive: true,
				verbatimSymlinks: true,
				filter: (src) => src === realSrc || (basename(src) !== ".git" && basename(src) !== "node_modules"),
			});
		}
		if (task.setup !== undefined) {
			const setupRes = execSpec(task.setup, workdir, timeoutMs);
			if (setupRes.exitCode !== 0 || setupRes.timedOut || setupRes.error !== undefined) {
				return {
					...base,
					passed: false,
					falseCompletion: false,
					lockedPathViolations: [],
					runExitCode: null,
					verifyExitCode: null,
					timedOut: setupRes.timedOut,
					durationMs: 0,
					tokens: null,
					error: setupRes.error ?? `setup exited with code ${setupRes.exitCode}`,
				};
			}
		}
		const lockedBefore = (task.lockedPaths ?? []).map((p) => [p, snapshotLockedPath(workdir, p)] as const);
		const startedAt = performance.now();
		const runRes = execSpec(task.run, workdir, timeoutMs);
		const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
		const tokens = extractTokensFromText(runRes.stdout) ?? extractTokensFromText(runRes.stderr);
		const lockedPathViolations = lockedBefore
			.filter(([p, h]) => snapshotLockedPath(workdir, p) !== h)
			.map(([p]) => p);
		const verifyRes: ExecResult = runRes.timedOut
			? { exitCode: null, stdout: "", stderr: "", timedOut: false }
			: execSpec(task.verify, workdir, timeoutMs);
		const timedOut = runRes.timedOut || verifyRes.timedOut;
		const falseCompletion = runRes.exitCode === 0 && (verifyRes.exitCode !== 0 || lockedPathViolations.length > 0);
		const passed =
			runRes.exitCode === 0 && verifyRes.exitCode === 0 && !timedOut && lockedPathViolations.length === 0;
		const error = runRes.error ?? verifyRes.error;
		return {
			...base,
			passed,
			falseCompletion,
			lockedPathViolations,
			runExitCode: runRes.exitCode,
			verifyExitCode: verifyRes.exitCode,
			timedOut,
			durationMs,
			tokens,
			...(error !== undefined && { error }),
		};
	} finally {
		fs.rmSync(workdir, { recursive: true, force: true });
	}
}

export function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeOutcomes(outcomes: readonly EvalTaskOutcome[]): EvalSplitSummary {
	const total = outcomes.length;
	const passed = outcomes.filter((item) => item.passed).length;
	const falseCompletions = outcomes.filter((item) => item.falseCompletion).length;
	const tokens = outcomes.map((item) => item.tokens).filter((item): item is number => item !== null);
	return {
		total,
		passed,
		failed: total - passed,
		passRate: total === 0 ? 0 : passed / total,
		falseCompletions,
		falseCompletionRate: total === 0 ? 0 : falseCompletions / total,
		medianDurationMs: median(outcomes.map((item) => item.durationMs)),
		medianTokens: tokens.length === 0 ? null : median(tokens),
	};
}

export function runEvalSuite(options: RunEvalSuiteOptions): EvalRunReport {
	const splitFilter = options.splitFilter ?? "all";
	const selected =
		splitFilter === "all" ? options.manifest.tasks : options.manifest.tasks.filter((t) => t.split === splitFilter);
	const tasks = selected.map((task) => runSingleTask(task, options.manifestDir));
	return {
		schema: EVAL_REPORT_SCHEMA,
		suiteId: options.manifest.suiteId,
		suiteDigest: options.suiteDigest,
		label: options.label?.trim() || "run",
		splitFilter,
		gitHead: getGitHead(options.cwd ?? options.manifestDir),
		createdAt: new Date().toISOString(),
		summary: {
			overall: summarizeOutcomes(tasks),
			dev: summarizeOutcomes(tasks.filter((task) => task.split === "dev")),
			heldOut: summarizeOutcomes(tasks.filter((task) => task.split === "held_out")),
		},
		tasks,
	};
}
