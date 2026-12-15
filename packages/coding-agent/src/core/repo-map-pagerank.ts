/**
 * Structural Symbol-Graph RepoMap with Personalized PageRank (`OMK_REPO_MAP=1`
 * or `OMK_HARNESS_V32=1`).
 *
 * Clean-room synthesis of graph-ranked repository outlines (Aider Repo Map,
 * Agentless arXiv:2407.01489, Harness Engineering arXiv:2609.00006): ranks
 * workspace files by deterministic Personalized PageRank seeded on active
 * files and binary-searches the widest elided skeleton fitting `tokenBudget`.
 */

import { isAbsolute, relative, resolve } from "node:path";
import {
	type FileSymbolIndex,
	normalizePosixRelPath,
	type SymbolDef,
	scanWorkspaceSymbols,
} from "./repo-map-symbols.ts";
import { estimateTextTokens } from "./text-token-estimate.ts";

export {
	DEFAULT_REPO_MAP_MAX_FILE_BYTES,
	DEFAULT_REPO_MAP_MAX_FILES,
	extractFileSymbols,
	type FileSymbolIndex,
	type ScanWorkspaceSymbolsOptions,
	type SymbolDef,
	type SymbolKind,
	scanWorkspaceSymbols,
} from "./repo-map-symbols.ts";

export const REPO_MAP_ENV = "OMK_REPO_MAP";
export const DEFAULT_REPO_MAP_TOKEN_BUDGET = 1_500;
export const DEFAULT_PAGERANK_DAMPING = 0.85;
export const DEFAULT_PAGERANK_MAX_ITERATIONS = 30;

export interface RepoMapEntry {
	readonly relPath: string;
	readonly rank: number;
	readonly symbols: readonly SymbolDef[];
}

export interface RepoMapResult {
	readonly markdown: string;
	readonly estimatedTokens: number;
	readonly tokenBudget: number;
	readonly filesScanned: number;
	readonly filesIncluded: number;
	readonly convergedIterations: number;
	readonly entries: readonly RepoMapEntry[];
}

export interface RepoMapOptions {
	readonly activeFiles?: readonly string[];
	readonly tokenBudget?: number;
	readonly maxFiles?: number;
	readonly maxFileBytes?: number;
	readonly damping?: number;
	readonly maxIterations?: number;
}

export function isRepoMapEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[REPO_MAP_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_HARNESS_V32?.trim() === "1";
}

export function computePersonalizedPageRank(
	files: readonly FileSymbolIndex[],
	activeFiles: readonly string[] = [],
	damping = DEFAULT_PAGERANK_DAMPING,
	maxIterations = DEFAULT_PAGERANK_MAX_ITERATIONS,
): { readonly entries: readonly RepoMapEntry[]; readonly convergedIterations: number } {
	const n = files.length;
	if (n === 0) return { entries: [], convergedIterations: 0 };
	const d = Number.isFinite(damping) && damping > 0 && damping < 1 ? damping : DEFAULT_PAGERANK_DAMPING;
	const iters =
		Number.isFinite(maxIterations) && maxIterations >= 1
			? Math.trunc(maxIterations)
			: DEFAULT_PAGERANK_MAX_ITERATIONS;

	const symToOwners = new Map<string, number[]>();
	for (let i = 0; i < n; i += 1) {
		for (const def of files[i].defs) {
			const owners = symToOwners.get(def.name) ?? [];
			if (owners[owners.length - 1] !== i) owners.push(i);
			symToOwners.set(def.name, owners);
		}
	}

	const outEdges: Array<Array<{ readonly to: number; readonly weight: number }>> = Array.from({ length: n }, () => []);
	const outTotals = new Float64Array(n);
	for (let i = 0; i < n; i += 1) {
		const weights = new Map<number, number>();
		for (const token of files[i].refTokens) {
			const owners = symToOwners.get(token);
			if (!owners || owners.length === 0) continue;
			const w = 1 / owners.length;
			for (const j of owners) {
				if (j === i) continue;
				weights.set(j, (weights.get(j) ?? 0) + w);
			}
		}
		let sum = 0;
		for (const [to, weight] of weights) {
			outEdges[i].push({ to, weight });
			sum += weight;
		}
		outTotals[i] = sum;
	}

	const activeSet = new Set(activeFiles.map((p) => normalizePosixRelPath(p)));
	const matchedActive: number[] = [];
	for (let i = 0; i < n; i += 1) {
		if (activeSet.has(files[i].relPath)) matchedActive.push(i);
	}
	const p = new Float64Array(n);
	if (matchedActive.length > 0) {
		const base = 0.3 / n;
		const boost = 0.7 / matchedActive.length;
		p.fill(base);
		for (const idx of matchedActive) p[idx] += boost;
	} else {
		p.fill(1 / n);
	}

	let rank = Float64Array.from(p);
	let completed = 0;
	for (let iter = 0; iter < iters; iter += 1) {
		const next = new Float64Array(n);
		let dangling = 0;
		for (let i = 0; i < n; i += 1) {
			const total = outTotals[i];
			if (total <= 0) {
				dangling += rank[i];
				continue;
			}
			const share = (d * rank[i]) / total;
			for (const edge of outEdges[i]) next[edge.to] += share * edge.weight;
		}
		let delta = 0;
		for (let i = 0; i < n; i += 1) {
			next[i] += (1 - d + d * dangling) * p[i];
			delta += Math.abs(next[i] - rank[i]);
		}
		rank = next;
		completed = iter + 1;
		if (delta < 1e-6) break;
	}

	const entries: RepoMapEntry[] = files
		.map((f, idx) => ({ relPath: f.relPath, rank: rank[idx], symbols: f.defs }))
		.sort((a, b) => b.rank - a.rank || a.relPath.localeCompare(b.relPath));
	return { entries, convergedIterations: completed };
}

function renderEntriesMarkdown(entries: readonly RepoMapEntry[], count: number): string {
	if (count <= 0) return "";
	const blocks: string[] = [];
	for (let i = 0; i < count; i += 1) {
		const e = entries[i];
		const symLines = e.symbols.slice(0, 12).map((s) => `- L${s.line}: ${s.signature}`);
		blocks.push(symLines.length > 0 ? `## ${e.relPath}\n${symLines.join("\n")}` : `## ${e.relPath}`);
	}
	return blocks.join("\n\n");
}

export function normalizeActiveFilePath(cwd: string, rawPath: string): string | undefined {
	if (!rawPath || rawPath.includes("\0")) return undefined;
	const rootDir = resolve(cwd);
	const full = resolve(rootDir, rawPath.trim());
	const rel = relative(rootDir, full);
	if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return undefined;
	return normalizePosixRelPath(rel);
}

export function buildRepoMap(cwd: string, options: RepoMapOptions = {}): RepoMapResult {
	const tokenBudget =
		Number.isFinite(options.tokenBudget) && (options.tokenBudget ?? 0) >= 64
			? Math.trunc(options.tokenBudget!)
			: DEFAULT_REPO_MAP_TOKEN_BUDGET;
	const scanned = scanWorkspaceSymbols(cwd, options);
	const normalizedActive = (options.activeFiles ?? [])
		.map((p) => normalizeActiveFilePath(cwd, p))
		.filter((p): p is string => p !== undefined);
	const { entries, convergedIterations } = computePersonalizedPageRank(
		scanned,
		normalizedActive,
		options.damping,
		options.maxIterations,
	);
	let lo = 0;
	let hi = entries.length;
	let bestCount = 0;
	let bestMd = "";
	let bestTokens = 0;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const md = renderEntriesMarkdown(entries, mid);
		const tokens = md.length === 0 ? 0 : estimateTextTokens(md).tokens;
		if (tokens <= tokenBudget) {
			bestCount = mid;
			bestMd = md;
			bestTokens = tokens;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return {
		markdown: bestMd,
		estimatedTokens: bestTokens,
		tokenBudget,
		filesScanned: scanned.length,
		filesIncluded: bestCount,
		convergedIterations,
		entries,
	};
}
