import type { LoadedExtensionInfo } from "../extensions/internal-loaded-extensions.ts";

export const WORKER_EXTENSIONS_ENV = "OMK_WORKER_EXTENSIONS";

export interface WorkerExtensionChoice {
	/** Extension files a worker loads. */
	readonly paths: readonly string[];
	/** What the user should know about the choice, one sentence each. */
	readonly notes: readonly string[];
}

/**
 * Which of the lead's extensions a native worker loads, by the rule worker processes follow: only the one that
 * registered the worker's model provider, unless `OMK_WORKER_EXTENSIONS` is `all` or lists names or paths.
 */
export function selectWorkerExtensions(
	loaded: readonly LoadedExtensionInfo[],
	setting: string | undefined,
	provider: string | undefined,
): WorkerExtensionChoice {
	if (setting?.trim().toLowerCase() === "all") return { paths: loaded.map((it) => it.resolvedPath), notes: [] };
	const chosen = new Set(loaded.filter((it) => provider !== undefined && it.providers.includes(provider)));
	const notes: string[] = [];
	for (const entry of new Set((setting ?? "").split(",").map((part) => part.trim()))) {
		if (!entry) continue;
		const byPath = loaded.filter((it) => it.resolvedPath === entry);
		const matches = byPath.length > 0 ? byPath : loaded.filter((it) => it.name === entry);
		if (matches.length === 1) chosen.add(matches[0]);
		else if (matches.length === 0) notes.push(`${WORKER_EXTENSIONS_ENV}: no loaded extension matches ${entry}`);
		else {
			notes.push(
				`${WORKER_EXTENSIONS_ENV}: ${matches.length} loaded extensions are called ${entry}, so subagents load none of them; use the path`,
			);
		}
	}
	for (const it of loaded) {
		if (chosen.has(it) || !it.hooks.includes("before_provider_request")) continue;
		notes.push(
			`${it.name} changes provider requests but is not loaded in subagents; set ${WORKER_EXTENSIONS_ENV}=${it.name} to load it`,
		);
	}
	return { paths: [...chosen].map((it) => it.resolvedPath), notes };
}
