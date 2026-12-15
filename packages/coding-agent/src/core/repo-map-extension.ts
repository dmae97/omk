/**
 * Opt-in RepoMap extension (`OMK_REPO_MAP=1` or `OMK_HARNESS_V32=1`).
 * Tracks recently read/edited workspace files and appends a bounded
 * Personalized PageRank structural symbol map to the dynamic prompt tail on
 * `before_agent_start` without mutating the cached prompt prefix. Registers
 * zero handlers when disabled for G0 parity.
 */

import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import {
	buildRepoMap,
	DEFAULT_REPO_MAP_TOKEN_BUDGET,
	isRepoMapEnabled,
	normalizeActiveFilePath,
	type RepoMapOptions,
} from "./repo-map-pagerank.ts";

export const HARNESS_REPO_MAP_EVENT = "omk:harness:repo_map_injected";
const HEADER_TOKEN_RESERVE = 24;

export interface RepoMapExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly repoMapOptions?: RepoMapOptions;
}

const FILE_TOOLS = new Set(["read", "edit", "write", "str_replace"]);

export function createRepoMapExtension(options: RepoMapExtensionOptions = {}): ExtensionFactory {
	const env = options.env ?? process.env;
	return (omk: ExtensionAPI) => {
		if (!isRepoMapEnabled(env)) return;
		const activeFiles: string[] = [];

		omk.on("tool_call", (event, ctx) => {
			if (!FILE_TOOLS.has(event.toolName) || !event.input || typeof event.input !== "object") return undefined;
			const rawPath = (event.input as Record<string, unknown>).path;
			if (typeof rawPath === "string") {
				const normalized = normalizeActiveFilePath(ctx.cwd, rawPath);
				if (normalized) {
					const idx = activeFiles.indexOf(normalized);
					if (idx >= 0) activeFiles.splice(idx, 1);
					activeFiles.unshift(normalized);
					if (activeFiles.length > 16) activeFiles.length = 16;
				}
			}
			return undefined;
		});

		omk.on("before_agent_start", (event, ctx) => {
			const totalBudget =
				Number.isFinite(options.repoMapOptions?.tokenBudget) && (options.repoMapOptions?.tokenBudget ?? 0) >= 64
					? Math.trunc(options.repoMapOptions!.tokenBudget!)
					: DEFAULT_REPO_MAP_TOKEN_BUDGET;
			const bodyBudget = Math.max(64, totalBudget - HEADER_TOKEN_RESERVE);
			const result = buildRepoMap(ctx.cwd, {
				...options.repoMapOptions,
				tokenBudget: bodyBudget,
				activeFiles: [...activeFiles, ...(options.repoMapOptions?.activeFiles ?? [])],
			});
			if (!result.markdown) return undefined;
			omk.events.emit(HARNESS_REPO_MAP_EVENT, {
				filesScanned: result.filesScanned,
				filesIncluded: result.filesIncluded,
				estimatedTokens: result.estimatedTokens,
				convergedIterations: result.convergedIterations,
			});
			return {
				systemPrompt: `${event.systemPrompt}\n\n# Repository Symbol Map (Personalized PageRank, <= ${totalBudget} tok)\n${result.markdown}`,
			};
		});
	};
}
