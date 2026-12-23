/**
 * Keeps one run's provider requests on the agent's live model, thinking level, system prompt and tools.
 * A request takes what changed since the previous one, so an unchanged turn sends the same bytes and a
 * prepareNextTurn override stays in effect. A tool disabled after its request was sent does not run.
 */
import type { ModelContract } from "./run-model-contract.ts";
import type {
	AgentContext,
	AgentLoopConfig,
	AgentLoopTurnUpdate,
	AgentMessage,
	AgentState,
	AgentTool,
} from "./types.ts";

/** The parts of an `Agent` a running loop keeps reading. */
export interface LiveAgent {
	readonly state: AgentState;
	readonly modelContract?: ModelContract;
	toolTimeouts?: AgentLoopConfig["toolTimeouts"];
	prepareTools?: (tools: AgentTool[], pending: readonly AgentMessage[]) => AgentTool[];
	beforeToolCall?: AgentLoopConfig["beforeToolCall"];
}

/** The tools a request carries: the active set, as `prepareTools` selects it. */
export function selectRequestTools(agent: LiveAgent, pending: readonly AgentMessage[]): AgentTool[] {
	return (agent.prepareTools?.(agent.state.tools.slice(), pending) ?? agent.state.tools).slice();
}

function readState(agent: LiveAgent) {
	const { model, thinkingLevel, systemPrompt, systemPromptCacheBoundary, systemPromptCacheBoundaryBypass, tools } =
		agent.state;
	return {
		model,
		thinkingLevel,
		systemPrompt,
		systemPromptCacheBoundary,
		systemPromptCacheBoundaryBypass,
		tools,
		toolTimeouts: agent.toolTimeouts,
	};
}

type LiveState = ReturnType<typeof readState>;

const unchanged = (now: LiveState, before: LiveState, keys: readonly (keyof LiveState)[]): boolean =>
	keys.every((key) => now[key] === before[key]);

const PROMPT_KEYS = ["systemPrompt", "systemPromptCacheBoundary", "systemPromptCacheBoundaryBypass"] as const;

export function createLiveRequestHooks(agent: LiveAgent): Pick<AgentLoopConfig, "prepareRequest" | "beforeToolCall"> {
	let seen = readState(agent);
	let sent: readonly AgentTool[] | undefined;
	const beforeToolCall = agent.beforeToolCall;
	return {
		prepareRequest(context: AgentContext): AgentLoopTurnUpdate | undefined {
			const now = readState(agent);
			const firstRequest = sent === undefined;
			sent ??= context.tools ?? [];
			// The first request was built from this state a moment ago.
			if (firstRequest && unchanged(now, seen, Object.keys(now) as (keyof LiveState)[])) return undefined;
			const selected = selectRequestTools(agent, []);
			const update: AgentLoopTurnUpdate = {};
			// Compared by name, not identity: a selector may wrap a tool anew on every call.
			const toolsChanged =
				now.tools !== seen.tools ||
				now.model !== seen.model ||
				selected.length !== sent.length ||
				selected.some((tool, index) => tool.name !== sent?.[index]?.name);
			const promptChanged = !unchanged(now, seen, PROMPT_KEYS);
			if (toolsChanged || promptChanged) {
				update.context = {
					...context,
					...(promptChanged && {
						systemPrompt: now.systemPrompt,
						systemPromptCacheBoundary: now.systemPromptCacheBoundary,
						systemPromptCacheBoundaryBypass: now.systemPromptCacheBoundaryBypass,
					}),
					...(toolsChanged && { tools: selected }),
				};
			}
			// A model contract is pinned for the run, so its model and thinking level are too.
			if (agent.modelContract === undefined && now.model !== seen.model) update.model = now.model;
			if (agent.modelContract === undefined && now.thinkingLevel !== seen.thinkingLevel) {
				update.thinkingLevel = now.thinkingLevel;
			}
			if (now.toolTimeouts !== seen.toolTimeouts) update.toolTimeouts = now.toolTimeouts;
			seen = now;
			sent = selected;
			return update;
		},
		async beforeToolCall(context, signal) {
			const name = context.toolCall.name;
			const named = (tool: AgentTool) => tool.name === name;
			// A selector may send a tool under a name the active set does not hold, so it is asked too.
			if (sent?.some(named) && !agent.state.tools.some(named) && !selectRequestTools(agent, []).some(named)) {
				return { block: true, reason: `Tool ${name} was disabled during this run` };
			}
			return beforeToolCall?.(context, signal);
		},
	};
}
