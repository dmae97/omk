export { discoverSubagentSpecs, type SubagentDiscoveryOptions } from "./agent-discovery.ts";
export {
	formatSubagentDiscovery,
	type SubagentSearchMatch,
	searchSubagentSpecs,
} from "./catalog-search.ts";
export {
	applyOmkSubagentDefaults,
	inferSubagentArchetype,
	normalizeExternalToolNames,
	normalizeSubagentModelTier,
	type RawAgentFrontmatter,
} from "./defaults.ts";
export {
	DEFAULT_MAX_ACTIVE_SUBAGENTS,
	DEFAULT_MAX_SUBAGENT_DEPTH,
	SubagentManager,
	type SubagentManagerOptions,
} from "./manager.ts";
export {
	BUILTIN_SUBAGENT_PRESETS,
	READ_ONLY_SUBAGENT_TOOLS,
	resolveSubagentModelTier,
	resolveSubagentToolNames,
	WRITE_SUBAGENT_TOOLS,
} from "./presets.ts";
export { SubagentTypeRegistry } from "./registry.ts";
export { getDefaultSubagentRunnerFactory, registerDefaultSubagentRunnerFactory } from "./runner-hook.ts";
export { createSessionSubagentRunner, type SessionSubagentRunnerHost } from "./session-runner.ts";
export {
	type DefineSubagentInput,
	type InvokeSubagentInput,
	NATIVE_SUBAGENTS_ENV,
	type SubagentArchetype,
	type SubagentInstanceSnapshot,
	type SubagentLiveState,
	type SubagentModelTier,
	type SubagentNotification,
	type SubagentRunner,
	type SubagentSource,
	type SubagentTurnRequest,
	type SubagentTurnResult,
	type SubagentTypeSpec,
	type SubagentWorkspaceHandle,
	type SubagentWorkspaceMode,
} from "./types.ts";
export {
	cleanupSubagentWorkspace,
	type GitCommandRunner,
	prepareSubagentWorkspace,
} from "./workspace-isolation.ts";
