import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_PARETO_DEFAULTS } from "../harness-loop/defaults.ts";
import {
	resolveImpactedTestDistances,
	testStemName,
} from "./blueprint-graph.ts";

export const GOAL_TWO_STAGE_VERIFY_ENV = "OMK_GOAL_VERIFY_TWO_STAGE";

export function isGoalTwoStageVerifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[GOAL_TWO_STAGE_VERIFY_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

export type VerifyRunnerKind = "vitest" | "jest" | "node-test" | "pytest" | "cargo" | "custom";

export interface InferredVerifyConfig {
	readonly ecosystem: "node" | "python" | "rust";
	readonly runner: VerifyRunnerKind;
	readonly stage2Command: string;
	readonly stage1TimeoutMs: number;
}

export interface TwoStagePlan {
	readonly stage: "stage1-subset" | "stage2-full";
	readonly command: string;
	readonly timeoutMs: number;
	readonly relatedTests: readonly string[];
	readonly requiresStage2OnPass: boolean;
}

/** Zero-Config verification inference from `package.json`, `pyproject.toml`, or `Cargo.toml`. */
export function inferVerifyConfig(cwd: string): InferredVerifyConfig | undefined {
	const timeout = HARNESS_PARETO_DEFAULTS.STAGE1_FAST_CHECK_TIMEOUT_MS;
	const pkgPath = join(cwd, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
				scripts?: Record<string, string>;
				dependencies?: Record<string, string>;
				devDependencies?: Record<string, string>;
			};
			const testScript = pkg.scripts?.test?.trim() ?? "";
			const hasVitest = Boolean(
				pkg.devDependencies?.vitest || pkg.dependencies?.vitest || /vitest/.test(testScript),
			);
			const hasJest = Boolean(pkg.devDependencies?.jest || pkg.dependencies?.jest || /\bjest\b/.test(testScript));
			const hasNodeTest = /node\s+--test/.test(testScript);
			const runner: VerifyRunnerKind = hasVitest
				? "vitest"
				: hasJest
					? "jest"
					: hasNodeTest
						? "node-test"
						: "custom";
			const stage2Command =
				testScript && !/no test specified/i.test(testScript)
					? "npm test"
					: hasVitest
						? "npx vitest run"
						: hasJest
							? "npx jest"
							: "";
			if (stage2Command) return { ecosystem: "node", runner, stage2Command, stage1TimeoutMs: timeout };
		} catch {
			// Fall through to other ecosystems.
		}
	}
	if (existsSync(join(cwd, "pyproject.toml"))) {
		return { ecosystem: "python", runner: "pytest", stage2Command: "pytest", stage1TimeoutMs: timeout };
	}
	if (existsSync(join(cwd, "Cargo.toml"))) {
		return { ecosystem: "rust", runner: "cargo", stage2Command: "cargo test", stage1TimeoutMs: timeout };
	}
	return undefined;
}

/**
 * Resolve tests impacted by `changedFiles` using reverse blueprint import traversal
 * ranked by shortest hop distance, basename match, and path.
 */
export function resolveRelatedTestFiles(
	cwd: string,
	changedFiles: readonly string[],
	workspaceFiles?: readonly string[],
): string[] {
	const files = workspaceFiles ?? listGitTrackedFiles(cwd);
	return resolveImpactedTestDistances(cwd, changedFiles, files).map((entry) => entry.testPath);
}

function listGitTrackedFiles(cwd: string): string[] {
	try {
		const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		return out
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.length > 0);
	} catch {
		return [];
	}
}

export function listGitChangedFiles(cwd: string): string[] {
	try {
		const out = execFileSync("git", ["diff", "--name-only", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5_000,
		});
		return out
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.length > 0);
	} catch {
		return [];
	}
}

function shellQuote(arg: string): string {
	return /^[A-Za-z0-9_./:-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Plan Stage-1 fast partial-graph check (<=15s) on intermediate turns and Stage-2 full suite on finish. */
export function planTwoStageVerification(options: {
	readonly cwd: string;
	readonly stage2Command: string;
	readonly isFinishAttempt: boolean;
	readonly runner?: VerifyRunnerKind;
	readonly changedFiles?: readonly string[];
	readonly workspaceFiles?: readonly string[];
	readonly stage1TimeoutMs?: number;
	readonly stage2TimeoutMs?: number;
}): TwoStagePlan {
	const stage1TimeoutMs = options.stage1TimeoutMs ?? HARNESS_PARETO_DEFAULTS.STAGE1_FAST_CHECK_TIMEOUT_MS;
	const stage2TimeoutMs = options.stage2TimeoutMs ?? 300_000;
	const changedFiles = options.changedFiles ?? listGitChangedFiles(options.cwd);
	const relatedTests = resolveRelatedTestFiles(options.cwd, changedFiles, options.workspaceFiles);

	if (options.isFinishAttempt || relatedTests.length === 0) {
		return {
			stage: "stage2-full",
			command: options.stage2Command,
			timeoutMs: stage2TimeoutMs,
			relatedTests,
			requiresStage2OnPass: false,
		};
	}

	const runner = options.runner ?? inferVerifyConfig(options.cwd)?.runner ?? "custom";
	const quoted = relatedTests.map(shellQuote).join(" ");
	let stage1Command: string | undefined;
	if (runner === "vitest") stage1Command = `npx vitest run ${quoted}`;
	else if (runner === "jest") stage1Command = `npx jest ${quoted}`;
	else if (runner === "node-test") stage1Command = `node --test ${quoted}`;
	else if (runner === "pytest") stage1Command = `pytest ${quoted}`;
	else if (runner === "cargo") {
		const filters = [...new Set(relatedTests.map(testStemName))].map(shellQuote);
		stage1Command =
			filters.length === 1 ? `cargo test ${filters[0]}` : filters.map((f) => `cargo test ${f}`).join(" && ");
	}

	if (!stage1Command) {
		return {
			stage: "stage2-full",
			command: options.stage2Command,
			timeoutMs: stage2TimeoutMs,
			relatedTests,
			requiresStage2OnPass: false,
		};
	}

	return {
		stage: "stage1-subset",
		command: stage1Command,
		timeoutMs: stage1TimeoutMs,
		relatedTests,
		requiresStage2OnPass: true,
	};
}
