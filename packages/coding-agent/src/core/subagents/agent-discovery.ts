/**
 * Multi-source subagent discovery with deterministic precedence and OMK defaults.
 *
 * Precedence (lowest to highest, built-ins always protected by the registry):
 *   1. External agent dirs (`~/.claude/agents`, `<cwd>/.claude/agents`, when enabled)
 *   2. User agent dir (`<agentDir>/agents`)
 *   3. Nearest ancestor project `.omk/agents`
 */

import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { getAgentDir } from "../../config.ts";
import { parseFrontmatter } from "../../utils/frontmatter.ts";
import { applyOmkSubagentDefaults, type RawAgentFrontmatter } from "./defaults.ts";
import type { SubagentSource, SubagentTypeSpec } from "./types.ts";

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MAX_AGENT_FILE_BYTES = 256 * 1024;
const MAX_SUBDIR_DEPTH = 1;

export interface SubagentDiscoveryOptions {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly includeExternalDirs?: boolean;
	readonly externalDirs?: readonly string[];
}

function isReadableDirectory(dir: string): boolean {
	try {
		return existsSync(dir) && statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | undefined {
	let current = resolve(cwd);
	for (;;) {
		const candidate = join(current, ".omk", "agents");
		if (isReadableDirectory(candidate)) return candidate;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

function normalizeSlug(raw: string): string | undefined {
	const slug = raw
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "")
		.slice(0, 48);
	return SAFE_SLUG_RE.test(slug) ? slug : undefined;
}

function deriveDescriptionFromBody(body: string): string {
	for (const rawLine of body.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#") || line.startsWith("```")) continue;
		return line.replace(/\s+/g, " ").slice(0, 160);
	}
	return "";
}

function isContainedInRoot(candidateReal: string, rootReal: string): boolean {
	return candidateReal === rootReal || candidateReal.startsWith(rootReal + sep);
}

function loadSpecsFromDir(
	dir: string,
	source: Extract<SubagentSource, "user" | "project" | "external">,
	depth = 0,
	visitedDirs = new Set<string>(),
	rootReal?: string,
): SubagentTypeSpec[] {
	if (!isReadableDirectory(dir)) return [];
	let canonicalDir: string;
	try {
		canonicalDir = realpathSync(dir);
	} catch {
		return [];
	}
	const effectiveRoot = rootReal ?? canonicalDir;
	if (!isContainedInRoot(canonicalDir, effectiveRoot) || visitedDirs.has(canonicalDir)) return [];
	visitedDirs.add(canonicalDir);

	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const specs: SubagentTypeSpec[] = [];
	const ordered = [...entries].sort((a, b) => String(a.name).localeCompare(String(b.name)));
	for (const entry of ordered) {
		const fileName = String(entry.name);
		const fullPath = join(dir, fileName);

		if (entry.isDirectory() && !fileName.startsWith(".") && depth < MAX_SUBDIR_DEPTH) {
			specs.push(...loadSpecsFromDir(fullPath, source, depth + 1, visitedDirs, effectiveRoot));
			continue;
		}
		if (!fileName.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		let raw: string;
		try {
			const fileReal = realpathSync(fullPath);
			if (!isContainedInRoot(fileReal, effectiveRoot)) continue;
			const st = statSync(fileReal);
			if (!st.isFile() || st.size === 0 || st.size > MAX_AGENT_FILE_BYTES) continue;
			raw = readFileSync(fileReal, "utf-8");
		} catch {
			continue;
		}

		let parsed: { frontmatter: RawAgentFrontmatter; body: string };
		try {
			parsed = parseFrontmatter<RawAgentFrontmatter>(raw);
		} catch {
			continue;
		}

		const stem = fileName.slice(0, -3);
		const rawName = typeof parsed.frontmatter.name === "string" ? parsed.frontmatter.name : stem;
		const name = normalizeSlug(rawName);
		if (!name) continue;

		const systemPrompt = parsed.body.trim();
		if (!systemPrompt) continue;
		const rawDesc =
			typeof parsed.frontmatter.description === "string"
				? parsed.frontmatter.description.replace(/\s+/g, " ").trim()
				: "";
		const description = rawDesc || deriveDescriptionFromBody(systemPrompt);
		if (!description) continue;

		specs.push(
			applyOmkSubagentDefaults({
				name,
				description,
				systemPrompt,
				frontmatter: parsed.frontmatter,
				source,
			}),
		);
	}
	return specs;
}

/** Discover and normalize subagent specs from external, user, and project directories. */
export function discoverSubagentSpecs(options: SubagentDiscoveryOptions): SubagentTypeSpec[] {
	const merged = new Map<string, SubagentTypeSpec>();
	const includeExternal = options.includeExternalDirs !== false;
	const externalDirs = options.externalDirs ?? [
		join(homedir(), ".claude", "agents"),
		join(resolve(options.cwd), ".claude", "agents"),
	];

	if (includeExternal) {
		for (const dir of externalDirs) {
			for (const spec of loadSpecsFromDir(dir, "external")) {
				merged.set(spec.name, spec);
			}
		}
	}

	const userDir = join(options.agentDir ?? getAgentDir(), "agents");
	for (const spec of loadSpecsFromDir(userDir, "user")) {
		merged.set(spec.name, spec);
	}

	const projectDir = findNearestProjectAgentsDir(options.cwd);
	if (projectDir && resolve(projectDir) !== resolve(userDir)) {
		for (const spec of loadSpecsFromDir(projectDir, "project")) {
			merged.set(spec.name, spec);
		}
	}

	return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
}
