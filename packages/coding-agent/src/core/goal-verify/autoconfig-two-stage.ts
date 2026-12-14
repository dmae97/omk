import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, normalize } from "node:path";
import { HARNESS_PARETO_DEFAULTS } from "../harness-loop/defaults.ts";
import { isTestFilePath } from "./anti-reward-hack.ts";
import { detectSourceLanguage } from "./ast-lexer.ts";
import { extractImportSpecifiers } from "./import-extractor.ts";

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

function normalizeRel(path: string): string {
	return normalize(path).replace(/\\/g, "/").replace(/^\.\//, "");
}

function resolveImportTarget(fromFile: string, spec: string, knownFiles: ReadonlySet<string>): string | undefined {
	if (spec.startsWith("./") || spec.startsWith("../")) {
		const raw = normalizeRel(join(dirname(fromFile), spec));
		const candidates = [
			raw,
			raw.replace(/\.js$/, ".ts"),
			raw.replace(/\.mjs$/, ".mts"),
			`${raw}.ts`,
			`${raw}.tsx`,
			`${raw}.js`,
			`${raw}.py`,
			`${raw}/index.ts`,
			`${raw}/index.js`,
		];
		return candidates.find((cand) => knownFiles.has(cand));
	}
	// Python relative dot imports (`from .utils import x`, `from ..core.auth import y`).
	if (spec.startsWith(".")) {
		let dots = 0;
		while (dots < spec.length && spec[dots] === ".") dots += 1;
		let baseDir = dirname(fromFile);
		for (let up = 1; up < dots; up += 1) baseDir = dirname(baseDir);
		const rest = spec.slice(dots).replace(/\./g, "/");
		const pyRel = normalizeRel(join(baseDir, rest ? `${rest}.py` : "__init__.py"));
		if (knownFiles.has(pyRel)) return pyRel;
		const pyPkg = normalizeRel(join(baseDir, rest, "__init__.py"));
		if (knownFiles.has(pyPkg)) return pyPkg;
		return undefined;
	}
	const pyPath = `${spec.replace(/\./g, "/")}.py`;
	if (knownFiles.has(pyPath)) return pyPath;
	return undefined;
}

function stemName(filePath: string): string {
	const base = basename(filePath, extname(filePath));
	return base.replace(/^(?:test_)/, "").replace(/(?:\.test|\.spec|_test)$/, "");
}

/**
 * Resolve tests impacted by `changedFiles` using reverse static import traversal
 * plus basename matching for direct source-to-test pairs.
 */
export function resolveRelatedTestFiles(
	cwd: string,
	changedFiles: readonly string[],
	workspaceFiles?: readonly string[],
): string[] {
	const files = (workspaceFiles ?? listGitTrackedFiles(cwd)).map(normalizeRel);
	const knownSet = new Set(files);
	const reverseDeps = new Map<string, Set<string>>();

	for (const file of files) {
		const language = detectSourceLanguage(file);
		if (!language) continue;
		const abs = join(cwd, file);
		if (!existsSync(abs)) continue;
		let source: string;
		try {
			source = readFileSync(abs, "utf8");
		} catch {
			continue;
		}
		for (const spec of extractImportSpecifiers(source, language)) {
			const target = resolveImportTarget(file, spec, knownSet);
			if (!target) continue;
			let callers = reverseDeps.get(target);
			if (!callers) {
				callers = new Set();
				reverseDeps.set(target, callers);
			}
			callers.add(file);
		}
	}

	const visited = new Set<string>();
	const queue = changedFiles.map(normalizeRel);
	for (const item of queue) visited.add(item);

	while (queue.length > 0) {
		const current = queue.shift()!;
		for (const importer of reverseDeps.get(current) ?? []) {
			if (!visited.has(importer)) {
				visited.add(importer);
				queue.push(importer);
			}
		}
	}

	const changedStems = new Set(changedFiles.map(stemName));
	const related = new Set<string>();
	for (const candidate of visited) {
		if (isTestFilePath(candidate)) related.add(candidate);
	}
	for (const file of files) {
		if (isTestFilePath(file) && changedStems.has(stemName(file))) related.add(file);
	}
	return [...related].sort();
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
		const filters = [...new Set(relatedTests.map(stemName))].map(shellQuote);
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
