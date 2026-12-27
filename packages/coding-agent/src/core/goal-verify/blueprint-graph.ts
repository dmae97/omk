import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, normalize } from "node:path";
import { isTestFilePath } from "./anti-reward-hack.ts";
import { detectSourceLanguage, type SourceLanguage } from "./ast-lexer.ts";
import { extractImportSpecifiers } from "./import-extractor.ts";

export interface ImpactedTestDistance {
	readonly testPath: string;
	readonly hopDistance: number;
	readonly stemMatched: boolean;
}

export function normalizeBlueprintPath(filePath: string): string {
	return normalize(filePath).replace(/\\/g, "/").replace(/^\.\//, "");
}

export function testStemName(filePath: string): string {
	const base = basename(filePath, extname(filePath));
	return base.replace(/^(?:test_)/, "").replace(/(?:\.test|\.spec|_test)$/, "");
}

function resolveJsTsTarget(fromFile: string, spec: string, knownFiles: ReadonlySet<string>): string | undefined {
	if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
	const raw = normalizeBlueprintPath(join(dirname(fromFile), spec));
	const candidates = [
		raw,
		raw.replace(/\.js$/, ".ts"),
		raw.replace(/\.jsx$/, ".tsx"),
		raw.replace(/\.mjs$/, ".mts"),
		raw.replace(/\.cjs$/, ".cts"),
		`${raw}.ts`,
		`${raw}.tsx`,
		`${raw}.mts`,
		`${raw}.cts`,
		`${raw}.js`,
		`${raw}.jsx`,
		`${raw}.mjs`,
		`${raw}.cjs`,
		`${raw}/index.ts`,
		`${raw}/index.tsx`,
		`${raw}/index.js`,
	];
	return candidates.find((cand) => knownFiles.has(cand));
}

function resolvePythonTarget(fromFile: string, spec: string, knownFiles: ReadonlySet<string>): string | undefined {
	if (spec.startsWith(".")) {
		let dots = 0;
		while (dots < spec.length && spec[dots] === ".") dots += 1;
		let baseDir = dirname(fromFile);
		for (let up = 1; up < dots; up += 1) baseDir = dirname(baseDir);
		const rest = spec.slice(dots).replace(/\./g, "/");
		const pyRel = normalizeBlueprintPath(join(baseDir, rest ? `${rest}.py` : "__init__.py"));
		if (knownFiles.has(pyRel)) return pyRel;
		const pyPkg = normalizeBlueprintPath(join(baseDir, rest, "__init__.py"));
		if (knownFiles.has(pyPkg)) return pyPkg;
		return undefined;
	}
	const modPath = spec.replace(/\./g, "/");
	for (const cand of [`${modPath}.py`, `${modPath}/__init__.py`]) {
		if (knownFiles.has(cand)) return cand;
	}
	return undefined;
}

function rustCandidatesForSegments(baseDir: string, segments: readonly string[]): string[] {
	if (segments.length === 0) return [];
	const out: string[] = [];
	// Walk from full path down to module prefix so `use crate::core::item` resolves to `src/core.rs`.
	for (let len = segments.length; len >= 1; len -= 1) {
		const joined = segments.slice(0, len).join("/");
		const prefix = baseDir === "." || baseDir === "" ? joined : `${baseDir}/${joined}`;
		out.push(`${prefix}.rs`, `${prefix}/mod.rs`);
	}
	return out;
}

function resolveRustTarget(fromFile: string, spec: string, knownFiles: ReadonlySet<string>): string | undefined {
	const clean = spec.trim();
	const fromDir = dirname(fromFile);
	if (clean.startsWith("crate::")) {
		const segs = clean.slice("crate::".length).split("::").filter(Boolean);
		const candidates = [...rustCandidatesForSegments("src", segs), ...rustCandidatesForSegments("", segs)];
		return candidates.find((c) => knownFiles.has(normalizeBlueprintPath(c)));
	}
	if (clean.startsWith("self::")) {
		const segs = clean.slice("self::".length).split("::").filter(Boolean);
		return rustCandidatesForSegments(fromDir, segs).find((c) => knownFiles.has(normalizeBlueprintPath(c)));
	}
	if (clean.startsWith("super::")) {
		let base = fromDir;
		let rest = clean;
		while (rest.startsWith("super::")) {
			base = dirname(base);
			rest = rest.slice("super::".length);
		}
		const segs = rest.split("::").filter(Boolean);
		return rustCandidatesForSegments(base, segs).find((c) => knownFiles.has(normalizeBlueprintPath(c)));
	}
	if (!clean.includes("::")) {
		const candidates = [
			...rustCandidatesForSegments(fromDir, [clean]),
			...rustCandidatesForSegments("src", [clean]),
		];
		return candidates.find((c) => knownFiles.has(normalizeBlueprintPath(c)));
	}
	return undefined;
}

export function resolveImportTarget(
	fromFile: string,
	spec: string,
	knownFiles: ReadonlySet<string>,
	language?: SourceLanguage,
): string | undefined {
	const lang = language ?? detectSourceLanguage(fromFile);
	if (lang === "rust") return resolveRustTarget(fromFile, spec, knownFiles);
	if (lang === "python") return resolvePythonTarget(fromFile, spec, knownFiles);
	return resolveJsTsTarget(fromFile, spec, knownFiles) ?? resolvePythonTarget(fromFile, spec, knownFiles);
}

/**
 * O(V+E) reverse-import blueprint BFS from `changedFiles`, recording shortest hop distance
 * to each impacted test file so direct dependents run first in Stage-1 checks.
 */
export function resolveImpactedTestDistances(
	cwd: string,
	changedFiles: readonly string[],
	workspaceFiles: readonly string[],
): ImpactedTestDistance[] {
	const files = workspaceFiles.map(normalizeBlueprintPath);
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
			const target = resolveImportTarget(file, spec, knownSet, language);
			if (!target) continue;
			let callers = reverseDeps.get(target);
			if (!callers) {
				callers = new Set();
				reverseDeps.set(target, callers);
			}
			callers.add(file);
		}
	}

	const distances = new Map<string, number>();
	const queue: string[] = [];
	for (const raw of changedFiles) {
		const norm = normalizeBlueprintPath(raw);
		if (!distances.has(norm)) {
			distances.set(norm, 0);
			queue.push(norm);
		}
	}

	let head = 0;
	while (head < queue.length) {
		const current = queue[head];
		const dist = distances.get(current) ?? 0;
		head += 1;
		for (const importer of reverseDeps.get(current) ?? []) {
			if (!distances.has(importer)) {
				distances.set(importer, dist + 1);
				queue.push(importer);
			}
		}
	}

	const changedStems = new Set(changedFiles.map(testStemName));
	const byPath = new Map<string, ImpactedTestDistance>();
	for (const [candidate, hopDistance] of distances) {
		if (isTestFilePath(candidate)) {
			byPath.set(candidate, {
				testPath: candidate,
				hopDistance,
				stemMatched: changedStems.has(testStemName(candidate)),
			});
		}
	}
	for (const file of files) {
		if (isTestFilePath(file) && changedStems.has(testStemName(file)) && !byPath.has(file)) {
			byPath.set(file, { testPath: file, hopDistance: 1, stemMatched: true });
		}
	}
	return rankRelatedTests([...byPath.values()]);
}

export function rankRelatedTests(entries: readonly ImpactedTestDistance[]): ImpactedTestDistance[] {
	return [...entries].sort(
		(a, b) =>
			a.hopDistance - b.hopDistance ||
			Number(b.stemMatched) - Number(a.stemMatched) ||
			a.testPath.localeCompare(b.testPath),
	);
}
