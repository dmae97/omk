import { basename, dirname, relative, sep } from "node:path";
import { minimatch } from "minimatch";
import { normalizePath } from "../utils/paths.ts";

function toPosixPath(path: string): string {
	return path.split(sep).join("/");
}

function matchesNormalizedPatterns(filePath: string, normalizedPatterns: readonly string[], baseDir: string): boolean {
	const rel = toPosixPath(relative(baseDir, filePath));
	const name = basename(filePath);
	const filePathPosix = toPosixPath(filePath);
	const isSkillFile = name === "SKILL.md";
	const parentDir = isSkillFile ? dirname(filePath) : undefined;
	const parentRel = isSkillFile ? toPosixPath(relative(baseDir, parentDir!)) : undefined;
	const parentName = isSkillFile ? basename(parentDir!) : undefined;
	const parentDirPosix = isSkillFile ? toPosixPath(parentDir!) : undefined;
	return normalizedPatterns.some((normalizedPattern) => {
		if (
			minimatch(rel, normalizedPattern) ||
			minimatch(name, normalizedPattern) ||
			minimatch(filePathPosix, normalizedPattern)
		)
			return true;
		if (!isSkillFile) return false;
		return (
			minimatch(parentRel!, normalizedPattern) ||
			minimatch(parentName!, normalizedPattern) ||
			minimatch(parentDirPosix!, normalizedPattern)
		);
	});
}

export function matchesAnyPattern(filePath: string, patterns: string[], baseDir: string): boolean {
	return matchesNormalizedPatterns(
		filePath,
		patterns.map((pattern) => toPosixPath(normalizePath(pattern))),
		baseDir,
	);
}

function normalizeExactPattern(pattern: string): string {
	const normalized = pattern.startsWith("./") || pattern.startsWith(".\\") ? pattern.slice(2) : pattern;
	return toPosixPath(normalizePath(normalized));
}

function matchesNormalizedExactSet(filePath: string, normalizedSet: ReadonlySet<string>, baseDir: string): boolean {
	if (normalizedSet.size === 0) return false;
	const rel = toPosixPath(relative(baseDir, filePath));
	const filePathPosix = toPosixPath(filePath);
	if (normalizedSet.has(rel) || normalizedSet.has(filePathPosix)) return true;
	if (basename(filePath) !== "SKILL.md") return false;
	const parentDir = dirname(filePath);
	const parentRel = toPosixPath(relative(baseDir, parentDir));
	const parentDirPosix = toPosixPath(parentDir);
	return normalizedSet.has(parentRel) || normalizedSet.has(parentDirPosix);
}

export function matchesAnyExactPattern(filePath: string, patterns: string[], baseDir: string): boolean {
	if (patterns.length === 0) return false;
	return matchesNormalizedExactSet(
		filePath,
		new Set(patterns.map((pattern) => normalizeExactPattern(pattern))),
		baseDir,
	);
}

export function getOverridePatterns(entries: string[]): string[] {
	return entries.filter((pattern) => pattern.startsWith("!") || pattern.startsWith("+") || pattern.startsWith("-"));
}

/** Pre-normalize override patterns once before checking many paths in the same scope. */
export function compileOverrideMatcher(patterns: readonly string[]): (filePath: string, baseDir: string) => boolean {
	const excludes: string[] = [];
	const forceIncludes = new Set<string>();
	const forceExcludes = new Set<string>();
	for (const pattern of patterns) {
		if (pattern.startsWith("!")) excludes.push(toPosixPath(normalizePath(pattern.slice(1))));
		else if (pattern.startsWith("+")) forceIncludes.add(normalizeExactPattern(pattern.slice(1)));
		else if (pattern.startsWith("-")) forceExcludes.add(normalizeExactPattern(pattern.slice(1)));
	}
	if (excludes.length === 0 && forceIncludes.size === 0 && forceExcludes.size === 0) {
		return () => true;
	}
	return (filePath: string, baseDir: string): boolean => {
		let enabled = true;
		if (excludes.length > 0 && matchesNormalizedPatterns(filePath, excludes, baseDir)) enabled = false;
		if (forceIncludes.size > 0 && matchesNormalizedExactSet(filePath, forceIncludes, baseDir)) enabled = true;
		if (forceExcludes.size > 0 && matchesNormalizedExactSet(filePath, forceExcludes, baseDir)) enabled = false;
		return enabled;
	};
}

export function isEnabledByOverrides(filePath: string, patterns: string[], baseDir: string): boolean {
	return compileOverrideMatcher(patterns)(filePath, baseDir);
}

/** Plain includes, then exclusions, forced exact includes and forced exact exclusions. */
export function applyPatterns(allPaths: string[], patterns: string[], baseDir: string): Set<string> {
	const includes: string[] = [];
	const excludes: string[] = [];
	const forceIncludes = new Set<string>();
	const forceExcludes = new Set<string>();
	for (const p of patterns) {
		if (p.startsWith("+")) forceIncludes.add(normalizeExactPattern(p.slice(1)));
		else if (p.startsWith("-")) forceExcludes.add(normalizeExactPattern(p.slice(1)));
		else if (p.startsWith("!")) excludes.push(toPosixPath(normalizePath(p.slice(1))));
		else includes.push(toPosixPath(normalizePath(p)));
	}
	let result =
		includes.length === 0
			? [...allPaths]
			: allPaths.filter((filePath) => matchesNormalizedPatterns(filePath, includes, baseDir));
	if (excludes.length > 0)
		result = result.filter((filePath) => !matchesNormalizedPatterns(filePath, excludes, baseDir));
	if (forceIncludes.size > 0) {
		const includedSet = new Set(result);
		for (const filePath of allPaths) {
			if (!includedSet.has(filePath) && matchesNormalizedExactSet(filePath, forceIncludes, baseDir)) {
				includedSet.add(filePath);
				result.push(filePath);
			}
		}
	}
	if (forceExcludes.size > 0)
		result = result.filter((filePath) => !matchesNormalizedExactSet(filePath, forceExcludes, baseDir));
	return new Set(result);
}
