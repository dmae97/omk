/**
 * On-demand deferred tool search and session-scoped activation (`OMK_TOOL_SEARCH=1`).
 *
 * When MCP/extension tool schemas exceed the model input budget and groups are withheld,
 * `tool_search` lets the model discover matching deferred tools by keyword and promote their
 * server groups into the active turn admission set without upfront schema bloat.
 */

import type { AgentTool } from "omk-agent-core";

export const TOOL_SEARCH_ENV = "OMK_TOOL_SEARCH";
export const TOOL_SEARCH_BUDGET_ENV = "OMK_TOOL_SEARCH_BUDGET_TOKENS";
export const TOOL_SEARCH_PINNED_GROUPS_ENV = "OMK_TOOL_SEARCH_PINNED_GROUPS";
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export const TOOL_SEARCH_DEFAULT_LIMIT = 8;
export const TOOL_SEARCH_MAX_LIMIT = 20;
export const TOOL_SEARCH_MAX_QUERY = 200;
export const TOOL_SEARCH_MAX_ACTIVATED_GROUPS = 16;
export const TOOL_SEARCH_DEFAULT_UPFRONT_BUDGET_TOKENS = 12_000;
export const TOOL_SEARCH_DEFAULT_PINNED_GROUPS: readonly string[] = ["adaptorch"];

export interface DeferredToolDescriptor {
	readonly name: string;
	readonly group: string;
	readonly description: string;
	readonly parameterKeys: readonly string[];
}

export interface ToolSearchMatch {
	readonly name: string;
	readonly group: string;
	readonly score: number;
	readonly description: string;
}

export function isToolSearchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[TOOL_SEARCH_ENV]?.trim() === "1";
}

export function resolveToolSearchUpfrontBudgetTokens(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[TOOL_SEARCH_BUDGET_ENV]?.trim();
	if (raw) {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
	}
	return TOOL_SEARCH_DEFAULT_UPFRONT_BUDGET_TOKENS;
}

export function resolveToolSearchPinnedGroups(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
	const raw = env[TOOL_SEARCH_PINNED_GROUPS_ENV];
	if (raw === undefined) return new Set(TOOL_SEARCH_DEFAULT_PINNED_GROUPS);
	const groups = raw
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	return new Set(groups);
}

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

function tokenize(text: string): string[] {
	const tokens: string[] = [];
	for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
		if (match[0].length > 0) tokens.push(match[0]);
	}
	return tokens;
}

function extractParameterKeys(parameters: unknown): string[] {
	if (!parameters || typeof parameters !== "object") return [];
	const props = (parameters as { properties?: unknown }).properties;
	if (!props || typeof props !== "object") return [];
	return Object.keys(props as Record<string, unknown>);
}

/** Build a searchable catalog for tools belonging to any group (e.g. MCP servers). */
export function buildDeferredToolCatalog(
	tools: readonly AgentTool[],
	groupOf: (toolName: string) => string | undefined,
): DeferredToolDescriptor[] {
	const catalog: DeferredToolDescriptor[] = [];
	for (const tool of tools) {
		const group = groupOf(tool.name);
		if (!group) continue;
		catalog.push({
			name: tool.name,
			group,
			description: (tool.description ?? "").trim().slice(0, 240),
			parameterKeys: extractParameterKeys(tool.parameters),
		});
	}
	return catalog;
}

/**
 * Deterministic BM25-inspired keyword ranker over deferred tool descriptors.
 * Scores exact name matches highest, then tool-name tokens, group/server tokens,
 * parameter keys, and description tokens with inverse-document-frequency weighting.
 */
export function searchDeferredTools(
	catalog: readonly DeferredToolDescriptor[],
	query: string,
	limit = TOOL_SEARCH_DEFAULT_LIMIT,
): ToolSearchMatch[] {
	const trimmed = query.trim().slice(0, TOOL_SEARCH_MAX_QUERY);
	const queryTokens = [...new Set(tokenize(trimmed))];
	if (queryTokens.length === 0 || catalog.length === 0) return [];
	const boundedLimit = Math.min(TOOL_SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
	const queryLower = trimmed.toLowerCase();

	const indexed = catalog.map((item) => {
		const nameTokens = new Set(tokenize(item.name));
		const groupTokens = new Set(tokenize(item.group));
		const paramTokens = new Set(item.parameterKeys.flatMap(tokenize));
		const descTokens = new Set(tokenize(item.description));
		const allTokens = new Set([...nameTokens, ...groupTokens, ...paramTokens, ...descTokens]);
		return { item, nameTokens, groupTokens, paramTokens, descTokens, allTokens };
	});

	const docFreq = new Map<string, number>();
	for (const doc of indexed) {
		for (const token of doc.allTokens) {
			docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
		}
	}

	const nDocs = indexed.length;
	const scored: ToolSearchMatch[] = [];
	for (const doc of indexed) {
		let score = 0;
		const nameLower = doc.item.name.toLowerCase();
		if (nameLower === queryLower) score += 20;
		else if (nameLower.includes(queryLower)) score += 8;

		for (const token of queryTokens) {
			const df = docFreq.get(token) ?? 0;
			if (df === 0) continue;
			const idf = Math.log(1 + (nDocs - df + 0.5) / (df + 0.5));
			let fieldWeight = 0;
			if (doc.nameTokens.has(token)) fieldWeight += 6;
			if (doc.groupTokens.has(token)) fieldWeight += 5;
			if (doc.paramTokens.has(token)) fieldWeight += 3;
			if (doc.descTokens.has(token)) fieldWeight += 2;
			score += fieldWeight * idf;
		}
		if (score > 0) {
			scored.push({
				name: doc.item.name,
				group: doc.item.group,
				score: Number(score.toFixed(4)),
				description: doc.item.description,
			});
		}
	}

	scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
	return scored.slice(0, boundedLimit);
}

/** Session-owned LRU registry of deferred tool groups promoted on demand via `tool_search`. */
export class DeferredToolActivator {
	private readonly cap: number;
	private readonly groups = new Set<string>();

	constructor(cap = TOOL_SEARCH_MAX_ACTIVATED_GROUPS) {
		this.cap = Math.max(1, Math.trunc(cap));
	}

	get size(): number {
		return this.groups.size;
	}

	clear(): void {
		this.groups.clear();
	}

	activeGroups(): ReadonlySet<string> {
		return new Set(this.groups);
	}

	/** Promote groups from search matches (LRU-capped). Returns newly activated group names. */
	activateGroups(groupNames: readonly string[]): string[] {
		const added: string[] = [];
		for (const group of groupNames) {
			const existed = this.groups.has(group);
			if (existed) {
				this.groups.delete(group);
				this.groups.add(group);
				continue;
			}
			this.groups.add(group);
			added.push(group);
			while (this.groups.size > this.cap) {
				const oldest = this.groups.values().next().value as string;
				this.groups.delete(oldest);
			}
		}
		return added;
	}
}
