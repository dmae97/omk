/**
 * Production SubagentRunner backed by in-process isolated AgentSessions with
 * bounded LRU/TTL hibernation, atomic in-flight disposal, unsubscribe cleanup,
 * checkpointed LoopGuardSnapshot continuity, and bounded parent handoffs.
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
import {
	DEFAULT_MAX_HANDOFF_CHARS,
	formatBoundedSubagentHandoff,
	type HibernatedSubagentCheckpoint,
	type PooledLiveSession,
	SubagentSessionMemoryPool,
	type SubagentSessionPoolOptions,
} from "./session-memory-pool.ts";
import type { SubagentRunner, SubagentTurnRequest, SubagentTurnResult } from "./types.ts";

export interface SessionSubagentRunnerHost {
	readonly getModel: () => Model<Api> | undefined;
	readonly getThinkingLevel?: () => ThinkingLevel | undefined;
	readonly modelRegistry: ModelRegistry;
	readonly agentDir?: string;
	readonly poolOptions?: SubagentSessionPoolOptions;
	readonly maxHandoffChars?: number;
}

interface WorkerSessionMeta {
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

/** Create a memory-bounded session-backed SubagentRunner with seamless checkpoint resume. */
export function createSessionSubagentRunner(host: SessionSubagentRunnerHost): SubagentRunner {
	const pool = new SubagentSessionMemoryPool<AgentSession>(host.poolOptions);
	const metaBySession = new WeakMap<AgentSession, WorkerSessionMeta>();
	const maxHandoffChars = host.maxHandoffChars ?? DEFAULT_MAX_HANDOFF_CHARS;

	async function createWorkerEntry(
		request: SubagentTurnRequest,
		checkpoint: HibernatedSubagentCheckpoint | undefined,
	): Promise<PooledLiveSession<AgentSession>> {
		const available = host.modelRegistry.getAvailable();
		const resolvedModel = resolveSubagentModelTier(request.modelTier, host.getModel(), available);
		const tools = resolveSubagentToolNames(request.spec);
		const guard = createSubagentLoopGuard({
			caps: request.spec.defaultCaps,
			...(checkpoint ? { resume: checkpoint.loopGuardSnapshot } : {}),
		});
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
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "message_end") return;
			const msg = event.message;
			if (msg.role === "user") {
				guard.observe(msg as Message);
				return;
			}
			if (msg.role !== "assistant" && msg.role !== "toolResult") return;
			if (guard.observe(msg as Message)) void session.abort().catch(() => {});
		});

		const modelLabel = resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : undefined;
		metaBySession.set(session, { guard, modelLabel });
		return {
			id: request.id,
			session,
			unsubscribe,
			snapshotGuard: () => guard.snapshot(),
			getGuardStop: () => guard.stopped,
			extractSummary: () => extractLastAssistantText(session),
			abort: () => session.abort(),
			dispose: () => session.dispose(),
			modelLabel,
			turns: checkpoint?.turns ?? 0,
			lastActiveAt: Date.now(),
			activeCount: 0,
		};
	}

	return {
		async runTurn(request: SubagentTurnRequest): Promise<SubagentTurnResult> {
			const priorCheckpoint = pool.getCheckpoint(request.id);
			if (priorCheckpoint?.stopped) {
				const stop = priorCheckpoint.stopped;
				return {
					text: formatBoundedSubagentHandoff(
						`[loop_guard:${stop.rule}] ${stop.message}\n\nPrior summary:\n${priorCheckpoint.summary}`,
						maxHandoffChars,
					),
					resolvedModel: priorCheckpoint.resolvedModel,
					loopGuardStop: stop,
				};
			}
			const entry = await pool.acquire(request.id, (ckpt) => createWorkerEntry(request, ckpt), request.signal);
			const meta = metaBySession.get(entry.session);
			const onAbort = () => {
				void entry.session.abort().catch(() => {});
			};
			let ranTurn = false;
			if (request.signal.aborted) {
				onAbort();
				await pool.release(request.id, false);
				throw new Error("Subagent turn aborted");
			}
			request.signal.addEventListener("abort", onAbort, { once: true });
			try {
				const freshSession = !entry.reused;
				const promptText =
					freshSession && priorCheckpoint
						? `[Subagent Role: ${request.role} (${request.spec.name}) | resumed after idle hibernation (turns=${priorCheckpoint.turns})]\n${request.spec.systemPrompt}\n\nPrior summary:\n${priorCheckpoint.summary}\n\n---\nFollow-up:\n${request.prompt}`
						: !freshSession && request.isFollowUp
							? request.prompt
							: `[Subagent Role: ${request.role} (${request.spec.name})]\n${request.spec.systemPrompt}\n\n---\nTask:\n${request.prompt}`;
				ranTurn = true;
				await entry.session.prompt(promptText);
				const stop: LoopGuardStop | undefined = meta?.guard.stopped;
				const rawText = extractLastAssistantText(entry.session);
				return {
					text: formatBoundedSubagentHandoff(
						stop ? `[loop_guard:${stop.rule}] ${stop.message}\n\nPartial output:\n${rawText}` : rawText,
						maxHandoffChars,
					),
					resolvedModel: entry.modelLabel,
					...(stop ? { loopGuardStop: stop } : {}),
				};
			} finally {
				request.signal.removeEventListener("abort", onAbort);
				await pool.release(request.id, ranTurn);
			}
		},

		async disposeInstance(subagentId: string): Promise<void> {
			await pool.dispose(subagentId);
		},

		evictIdle(forceAll = false): Promise<number> {
			return pool.evictIdle(forceAll);
		},

		getMemoryStats() {
			return pool.stats();
		},
	};
}

registerDefaultSubagentRunnerFactory(createSessionSubagentRunner);
