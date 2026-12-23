/**
 * Production SubagentRunner backed by in-process isolated AgentSessions.
 *
 * Each subagent instance keeps its own persistent `AgentSession` alive until
 * killed/disposed so follow-up `send_message` calls continue the exact same
 * conversation context while `createSubagentLoopGuard` enforces loop/cap stops.
 */

import type { AgentMessage } from "omk-agent-core";
import type { Message } from "omk-ai";
import type { AgentSession } from "../agent-session.ts";
import { emitSessionShutdownEvent } from "../extensions/runner.ts";
import { createAgentSession } from "../sdk.ts";
import { SessionManager } from "../session-manager.ts";
import { SettingsManager } from "../settings-manager.ts";
import { createSubagentLoopGuard, type LoopGuardStop, type SubagentLoopGuard } from "../subagent-loop-guard.ts";
import { resolveSubagentModelTier, resolveSubagentToolNames } from "./presets.ts";
import { type DefaultSubagentRunnerHost, registerDefaultSubagentRunnerFactory } from "./runner-hook.ts";
import { meterProviderCost } from "./turn-cost.ts";
import type { SubagentRunner, SubagentTurnRequest, SubagentTurnResult } from "./types.ts";

export type SessionSubagentRunnerHost = DefaultSubagentRunnerHost;

/** What the worker said in its current turn. */
interface WorkerTurn {
	/** Answers it gave before an extension queued another message. */
	readonly answers: string[];
	/** Text (or error) of the latest assistant message. */
	text?: string;
	answered: boolean;
}

interface LiveWorkerSession {
	readonly session: AgentSession;
	guard: SubagentLoopGuard;
	readonly modelLabel?: string;
	readonly takeCost: () => number | undefined;
	turn: WorkerTurn;
}

const newTurn = (): WorkerTurn => ({ answers: [], answered: false });

/** A message after a finished answer is a follow-up: its reply is added to the answer, never put in its place. */
function recordTurnText(turn: WorkerTurn, message: AgentMessage): void {
	if (message.role === "assistant") {
		const text = message.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
		turn.text = text || message.errorMessage || turn.text;
		turn.answered = message.stopReason === "stop" || message.stopReason === "length";
	} else if (message.role !== "toolResult" && turn.answered) {
		if (turn.text) turn.answers.push(turn.text);
		turn.text = undefined;
		turn.answered = false;
	}
}

function turnText(turn: WorkerTurn): string {
	const parts = turn.text ? [...turn.answers, turn.text] : turn.answers;
	return parts.join("\n\n---\n\n") || "(no assistant output)";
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

		const created = await createAgentSession({
			cwd: request.workspace.cwd,
			agentDir: host.agentDir,
			model: resolvedModel,
			modelRegistry: host.modelRegistry,
			sessionManager: SessionManager.inMemory(request.workspace.cwd),
			settingsManager: SettingsManager.inMemory(),
			tools,
			worker: { extensionPaths: host.extensionPaths?.(resolvedModel?.provider) ?? [] },
		});

		const session = created.session;
		await session.bindExtensions({ mode: "print" });
		const live: LiveWorkerSession = {
			session,
			guard,
			modelLabel: resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : undefined,
			takeCost: meterProviderCost(session.agent),
			turn: newTurn(),
		};
		session.subscribe((event) => {
			if (event.type !== "message_end") return;
			const msg = event.message;
			recordTurnText(live.turn, msg);
			if (msg.role !== "assistant" && msg.role !== "toolResult") return;
			const stop = live.guard.observe(msg as Message);
			if (stop) {
				void session.abort();
			}
		});
		sessions.set(request.id, live);
		return live;
	}

	return {
		async runTurn(request: SubagentTurnRequest): Promise<SubagentTurnResult> {
			// A turn that never gets a session never reaches a provider.
			const live = await ensureWorkerSession(request).catch((error: unknown) => {
				request.reportCost(0);
				throw error;
			});
			const onAbort = () => {
				void live.session.abort();
			};
			if (request.signal.aborted) {
				onAbort();
				request.reportCost(0);
				throw new Error("Subagent turn aborted");
			}
			request.signal.addEventListener("abort", onAbort, { once: true });
			try {
				const promptText = request.isFollowUp
					? request.prompt
					: `[Subagent Role: ${request.role} (${request.spec.name})]\n${request.spec.systemPrompt}\n\n---\nTask:\n${request.prompt}`;
				const stopped = live.guard.stopped;
				if (stopped) {
					// A follow-up gets fresh loop rules and keeps the caps and what the stopped turns used.
					const { caps } = live.guard.snapshot();
					live.guard = createSubagentLoopGuard({ resume: { caps, usage: stopped.usage } });
				}
				live.turn = newTurn();
				await live.session.prompt(promptText);
				const stop: LoopGuardStop | undefined = live.guard.stopped;
				const text = turnText(live.turn);
				return {
					text: stop ? `[loop_guard:${stop.rule}] ${stop.message}\n\nPartial output:\n${text}` : text,
					resolvedModel: live.modelLabel,
					...(stop ? { loopGuardStop: stop } : {}),
				};
			} finally {
				request.signal.removeEventListener("abort", onAbort);
				request.reportCost(live.takeCost());
			}
		},

		async disposeInstance(subagentId: string): Promise<void> {
			const live = sessions.get(subagentId);
			if (!live) return;
			sessions.delete(subagentId);
			await live.session.abort().catch(() => {});
			await emitSessionShutdownEvent(live.session.extensionRunner, { type: "session_shutdown", reason: "quit" });
			live.session.dispose();
		},
	};
}

registerDefaultSubagentRunnerFactory(createSessionSubagentRunner);
