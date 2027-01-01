/**
 * Production SubagentRunner backed by in-process isolated AgentSessions.
 *
 * Each subagent instance keeps its own persistent `AgentSession` alive until
 * killed/disposed so follow-up `send_message` calls continue the exact same
 * conversation context while `createSubagentLoopGuard` enforces loop/cap stops.
 */

import {
	type Api,
	type AssistantMessage,
	clampThinkingLevel,
	type Message,
	type Model,
	type ThinkingLevel,
} from "omk-ai";
import type { AgentSession } from "../agent-session.ts";
import type { ModelRegistry } from "../model-registry.ts";
import { createAgentSession } from "../sdk.ts";
import { SessionManager } from "../session-manager.ts";
import { SettingsManager } from "../settings-manager.ts";
import { createSubagentLoopGuard, type LoopGuardStop, type SubagentLoopGuard } from "../subagent-loop-guard.ts";
import { resolveSubagentModelTier, resolveSubagentToolNames } from "./presets.ts";
import { registerDefaultSubagentRunnerFactory } from "./runner-hook.ts";
import type { SubagentRunner, SubagentTurnRequest, SubagentTurnResult } from "./types.ts";

export interface SessionSubagentRunnerHost {
	readonly getModel: () => Model<Api> | undefined;
	readonly getThinkingLevel?: () => ThinkingLevel | undefined;
	readonly modelRegistry: ModelRegistry;
	readonly agentDir?: string;
}

interface LiveWorkerSession {
	readonly session: AgentSession;
	readonly guard: SubagentLoopGuard;
	readonly modelLabel?: string;
}

function extractLastAssistantText(session: AgentSession): string {
	const messages = session.state.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		const assistant = msg as AssistantMessage;
		const text = assistant.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		if (text) return text;
		if (assistant.errorMessage) return assistant.errorMessage;
	}
	return "(no assistant output)";
}

/** Create a session-backed SubagentRunner with persistent conversation reuse and loop-guard enforcement. */
export function createSessionSubagentRunner(host: SessionSubagentRunnerHost): SubagentRunner {
	const sessions = new Map<string, LiveWorkerSession>();

	async function ensureWorkerSession(request: SubagentTurnRequest): Promise<LiveWorkerSession> {
		const existing = sessions.get(request.id);
		if (existing) return existing;

		const available = host.modelRegistry.getAvailable();
		const resolvedModel = resolveSubagentModelTier(request.modelTier, host.getModel(), available);
		const tools = resolveSubagentToolNames(request.spec);
		const guard = createSubagentLoopGuard({ caps: request.spec.defaultCaps });
		const desiredThinking = request.thinkingLevel ?? host.getThinkingLevel?.();
		const thinkingLevel =
			resolvedModel && desiredThinking
				? (clampThinkingLevel(resolvedModel, desiredThinking) as ThinkingLevel)
				: undefined;

		const created = await createAgentSession({
			cwd: request.workspace.cwd,
			agentDir: host.agentDir,
			model: resolvedModel,
			...(thinkingLevel ? { thinkingLevel } : {}),
			modelRegistry: host.modelRegistry,
			sessionManager: SessionManager.inMemory(request.workspace.cwd),
			settingsManager: SettingsManager.inMemory(),
			tools,
		});

		const session = created.session;
		session.subscribe((event) => {
			if (event.type !== "message_end") return;
			const msg = event.message;
			if (msg.role !== "assistant" && msg.role !== "toolResult") return;
			const stop = guard.observe(msg as Message);
			if (stop) {
				void session.abort();
			}
		});

		const live: LiveWorkerSession = {
			session,
			guard,
			modelLabel: resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : undefined,
		};
		sessions.set(request.id, live);
		return live;
	}

	return {
		async runTurn(request: SubagentTurnRequest): Promise<SubagentTurnResult> {
			const live = await ensureWorkerSession(request);
			const onAbort = () => {
				void live.session.abort();
			};
			if (request.signal.aborted) {
				onAbort();
				throw new Error("Subagent turn aborted");
			}
			request.signal.addEventListener("abort", onAbort, { once: true });
			try {
				const promptText = request.isFollowUp
					? request.prompt
					: `[Subagent Role: ${request.role} (${request.spec.name})]\n${request.spec.systemPrompt}\n\n---\nTask:\n${request.prompt}`;
				await live.session.prompt(promptText);
				const stop: LoopGuardStop | undefined = live.guard.stopped;
				const text = extractLastAssistantText(live.session);
				return {
					text: stop ? `[loop_guard:${stop.rule}] ${stop.message}\n\nPartial output:\n${text}` : text,
					resolvedModel: live.modelLabel,
					...(stop ? { loopGuardStop: stop } : {}),
				};
			} finally {
				request.signal.removeEventListener("abort", onAbort);
			}
		},

		async disposeInstance(subagentId: string): Promise<void> {
			const live = sessions.get(subagentId);
			if (!live) return;
			sessions.delete(subagentId);
			await live.session.abort().catch(() => {});
			live.session.dispose();
		},
	};
}

registerDefaultSubagentRunnerFactory(createSessionSubagentRunner);
