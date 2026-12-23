/**
 * Fixed-schema `tool_search` tool that loads MCP tools on demand (`OMK_TOOL_SEARCH=1` or Core-4).
 */

import { Type } from "omk-ai";
import type { ToolDefinition } from "../extensions/types.ts";
import { createSyntheticSourceInfo } from "../source-info.ts";
import { mcpToolGroup } from "../tool-schema-budget.ts";
import {
	buildDeferredToolCatalog,
	DeferredToolActivator,
	isToolSearchEnabled,
	searchDeferredTools,
	TOOL_SEARCH_DEFAULT_LIMIT,
	TOOL_SEARCH_MAX_LIMIT,
	TOOL_SEARCH_MAX_QUERY,
	TOOL_SEARCH_TOOL_NAME,
	type ToolSearchMatch,
} from "../tool-search.ts";
export { DeferredToolActivator };

export interface ToolSearchToolDetails {
	readonly query: string;
	readonly limit: number;
	readonly matches: readonly ToolSearchMatch[];
	readonly activatedGroups: readonly string[];
}

export type ToolSearchRunner = (
	query: string,
	limit: number,
) => Promise<{ readonly matches: readonly ToolSearchMatch[]; readonly activatedGroups: readonly string[] }>;

function formatMatches(matches: readonly ToolSearchMatch[], activatedGroups: readonly string[]): string {
	if (matches.length === 0) return "No matching deferred tools found.";
	const lines = matches.map((m) => `${m.name} [${m.group}] — ${m.description || "(no description)"}`);
	if (activatedGroups.length > 0) {
		lines.push("", `Loaded, so you can call their tools now: ${activatedGroups.join(", ")}`);
	}
	return lines.join("\n");
}

/** `servers` is all the model learns about tools it has not loaded, so without it nothing would prompt a search. */
export function createToolSearchToolDefinition(run: ToolSearchRunner, servers: readonly string[] = []): ToolDefinition {
	return {
		name: TOOL_SEARCH_TOOL_NAME,
		label: "Tool search",
		description: `Find MCP tools that are not loaded, by keyword, and load the servers they belong to. You can call the tools in your next step.${
			servers.length > 0 ? ` Connected servers: ${servers.join(", ")}.` : ""
		}`,
		promptSnippet: "Find and load tools of connected MCP servers",
		parameters: Type.Object({
			query: Type.String({
				description: "Keywords describing the capability or tool needed.",
				maxLength: TOOL_SEARCH_MAX_QUERY,
			}),
			limit: Type.Optional(
				Type.Integer({
					description: `Maximum number of matching tools to return (1-${TOOL_SEARCH_MAX_LIMIT}, default ${TOOL_SEARCH_DEFAULT_LIMIT}).`,
					minimum: 1,
					maximum: TOOL_SEARCH_MAX_LIMIT,
				}),
			),
		}),
		async execute(_toolCallId, params) {
			const { query, limit } = params as { query: string; limit?: number };
			const bounded = Math.min(TOOL_SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(limit ?? TOOL_SEARCH_DEFAULT_LIMIT)));
			const clipped = query.slice(0, TOOL_SEARCH_MAX_QUERY);
			const { matches, activatedGroups } = await run(clipped, bounded);
			return {
				content: [{ type: "text", text: formatMatches(matches, activatedGroups) }],
				details: { query: clipped, limit: bounded, matches, activatedGroups } as ToolSearchToolDetails,
			};
		},
	} as ToolDefinition;
}

export function createSessionToolSearchTools(
	mcpToolNames: ReadonlySet<string>,
	registeredNames: readonly string[],
	getTools: () => Parameters<typeof buildDeferredToolCatalog>[0],
	activator: DeferredToolActivator,
): Array<{ definition: ToolDefinition; sourceInfo: ReturnType<typeof createSyntheticSourceInfo> }> {
	if (!isToolSearchEnabled() || mcpToolNames.size === 0 || registeredNames.includes(TOOL_SEARCH_TOOL_NAME)) {
		return [];
	}
	const servers = [...new Set([...mcpToolNames].map(mcpToolGroup))].sort();
	const definition = createToolSearchToolDefinition(async (query, limit) => {
		const catalog = buildDeferredToolCatalog(getTools(), (name) =>
			mcpToolNames.has(name) ? mcpToolGroup(name) : undefined,
		);
		const matches = searchDeferredTools(catalog, query, limit);
		const activatedGroups = activator.activateGroups(matches.map((m) => m.group));
		return { matches, activatedGroups };
	}, servers);
	return [{ definition, sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }) }];
}

export function withSessionToolSearch<T extends { definition: ToolDefinition }>(
	registeredTools: readonly T[],
	customTools: readonly ToolDefinition[],
	skillSearch: { withTool(tools: readonly ToolDefinition[], registeredNames: readonly string[]): ToolDefinition[] },
	mcpToolNames: ReadonlySet<string>,
	getTools: () => Parameters<typeof buildDeferredToolCatalog>[0],
	activator: DeferredToolActivator,
): Array<T | { definition: ToolDefinition; sourceInfo: ReturnType<typeof createSyntheticSourceInfo> }> {
	const registeredNames = registeredTools.map((tool) => tool.definition.name);
	const sdkTools = skillSearch.withTool(customTools, registeredNames);
	return [
		...registeredTools,
		...sdkTools.map((definition) => ({
			definition,
			sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
		})),
		...createSessionToolSearchTools(mcpToolNames, registeredNames, getTools, activator),
	];
}
