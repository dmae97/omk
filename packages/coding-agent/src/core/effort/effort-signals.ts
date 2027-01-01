/**
 * Pure trajectory signal extractor for EffortEngineV2.
 *
 * Uses phase-classifier rules, memoized v4 prompt classification, a bounded
 * sliding tool-turn window, edit-thrash detection, cap-retry detection, context
 * pressure ratio, remaining budget fraction, and frontier model family identity.
 * Never retains prompt text or emits raw IDs in telemetry.
 */

import type { Api, AssistantMessage, Context, Model } from "omk-ai";
import { resolveFrontierFamily } from "../frontier-harness/frontier-harness-resolver.ts";
import {
	decideCall,
	type Phase,
	type RecentCall,
	type ResolvedPhase,
	resolvePhase,
	type TodoKind,
	toolPhase,
} from "../phase-classifier.ts";
import { classifyTaskV4 } from "../reasoning-router-v4.ts";
import type { TaskClassV4 } from "../reasoning-router-v4-weights.ts";
import { getActiveRemainingBudget } from "../remaining-budget.ts";
import { RESPONSE_CAP_RETRY_DIAGNOSTIC } from "../response-reasoning-cap.ts";
import { estimateTextTokensFromParts } from "../text-token-estimate.ts";
import type { EffortTrajectorySignals } from "./effort-types.ts";

const MAX_SEEN_IDS = 8192;
const MAX_SEEN_CODE_UNITS = 1024 * 1024;

const RECENT_WINDOW = 8;
const MAX_EDIT_FILES = 32;

interface PromptClassMemo {
	readonly taskClass: TaskClassV4;
	readonly confidenceBand: "high" | "medium" | "low";
}

const promptClassCache = new WeakMap<object, PromptClassMemo>();
const messageTokenCache = new WeakMap<object, number>();

function extractTextFromMessage(message: Context["messages"][number]): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => {
			if (!part || typeof part !== "object") return false;
			const p = part as { type?: unknown; text?: unknown };
			return p.type === "text" && typeof p.text === "string";
		})
		.map((part) => part.text)
		.join("\n");
}

function classifyLatestUserMessage(context: Context): PromptClassMemo | undefined {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const msg = context.messages[i];
		if (msg.role !== "user") continue;
		const cached = promptClassCache.get(msg);
		if (cached) return cached;
		const text = extractTextFromMessage(msg).trim();
		if (!text) return undefined;
		const verdict = classifyTaskV4({ prompt: text, history: [], pressureBucket: 0 });
		const memo: PromptClassMemo = {
			taskClass: verdict.taskClass,
			confidenceBand: verdict.confidenceBand,
		};
		promptClassCache.set(msg, memo);
		return memo;
	}
	return undefined;
}

function lastAssistant(context: Context): AssistantMessage | undefined {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const msg = context.messages[i];
		if (msg.role === "assistant") return msg;
	}
	return undefined;
}

function collectFailedToolIds(context: Context): Set<string> {
	const failed = new Set<string>();
	for (const msg of context.messages) {
		if (msg.role === "toolResult" && msg.isError === true) failed.add(msg.toolCallId);
	}
	return failed;
}

function extractTextForPressure(message: Context["messages"][number]): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const p = part as { type?: unknown; text?: unknown; thinking?: unknown; arguments?: unknown };
		if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
		else if (p.type === "thinking" && typeof p.thinking === "string") parts.push(p.thinking);
		else if (p.type === "toolCall" && p.arguments !== undefined) {
			try {
				parts.push(JSON.stringify(p.arguments));
			} catch {
				/* ignore unserializable args */
			}
		}
	}
	return parts.join("\n");
}

function estimateContextPressure(context: Context, model: Model<Api>): number {
	if (!model.contextWindow || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0) return 0;
	let est = context.systemPrompt ? estimateTextTokensFromParts([context.systemPrompt]).tokens : 0;
	for (const msg of context.messages) {
		let tok = messageTokenCache.get(msg as object);
		if (tok === undefined) {
			const text = extractTextForPressure(msg);
			tok = text ? estimateTextTokensFromParts([text]).tokens : 0;
			messageTokenCache.set(msg as object, tok);
		}
		est += tok;
	}
	return Math.max(0, Math.min(1, est / model.contextWindow));
}

function countRecentCapRetries(context: Context): number {
	let count = 0;
	const start = Math.max(0, context.messages.length - 6);
	for (let i = start; i < context.messages.length; i++) {
		const msg = context.messages[i];
		if (msg.role !== "assistant" || !Array.isArray(msg.diagnostics)) continue;
		if (msg.diagnostics.some((d) => d.type === RESPONSE_CAP_RETRY_DIAGNOSTIC)) count += 1;
	}
	return count;
}

/** Stateful bounded signal tracker scoped to a single stream wrapper lifetime. */
export class EffortSignalTracker {
	private readonly seen = new Set<string>();
	private seenCodeUnits = 0;
	private saturated = false;
	private recent: RecentCall[] = [];
	private recentOutcomes: boolean[] = [];
	private readonly editedFiles = new Set<string>();
	private lastEditedFile = "";
	private consecutiveEditsOnFile = 0;
	private toolPrev: Phase | undefined;
	private resolved: ResolvedPhase | undefined;
	private readonly isSubagent: boolean;

	constructor(isSubagent = false) {
		this.isSubagent = isSubagent;
	}

	get isSaturated(): boolean {
		return this.saturated;
	}

	observe(
		model: Model<Api>,
		context: Context,
		todoKind: TodoKind | undefined,
		remainingBudgetOverride?: number,
	): EffortTrajectorySignals | undefined {
		if (this.saturated) return undefined;
		const last = lastAssistant(context);
		const failedIds = last ? collectFailedToolIds(context) : new Set<string>();
		let toolSignal: Phase | undefined;
		let sameKeyFailure = false;
		let parallelToolFanout = 0;

		for (const part of last?.content ?? []) {
			if (part.type !== "toolCall") continue;
			parallelToolFanout += 1;
			if (this.seen.has(part.id)) continue;
			if (this.seen.size >= MAX_SEEN_IDS || this.seenCodeUnits + part.id.length > MAX_SEEN_CODE_UNITS) {
				this.seen.clear();
				this.seenCodeUnits = 0;
				this.recent = [];
				this.saturated = true;
				return undefined;
			}
			this.seen.add(part.id);
			this.seenCodeUnits += part.id.length;
			const failed = failedIds.has(part.id);
			let phase: Phase | undefined;
			let key: string | null = null;
			if (part.name === "bash") {
				const command = typeof part.arguments?.command === "string" ? part.arguments.command : "";
				({ phase, key } = decideCall({ command, failed, prevPhase: this.toolPrev, recent: this.recent }));
				if (failed && key && this.recent.slice(-5).some((c) => c.failed && c.key === key)) {
					sameKeyFailure = true;
				}
				if (!failed && phase === "verify") {
					this.consecutiveEditsOnFile = 0;
				}
			} else {
				phase = toolPhase(part.name);
				if (phase === undefined) continue;
				if (phase === "edit") {
					const rawPath = typeof part.arguments?.path === "string" ? part.arguments.path.trim() : "";
					if (rawPath) {
						this.editedFiles.add(rawPath);
						if (this.editedFiles.size > MAX_EDIT_FILES) {
							const oldest = this.editedFiles.values().next().value;
							if (oldest !== undefined) this.editedFiles.delete(oldest);
						}
						if (rawPath === this.lastEditedFile) this.consecutiveEditsOnFile += 1;
						else {
							this.lastEditedFile = rawPath;
							this.consecutiveEditsOnFile = 1;
						}
					}
					key = rawPath ? `tool:${part.name}:${rawPath}` : `tool:${part.name}`;
					if (failed && this.recent.slice(-5).some((c) => c.failed && c.key === key)) {
						phase = "debug";
						sameKeyFailure = true;
					}
				}
			}
			this.recent = [...this.recent, { key, failed }].slice(-5);
			this.recentOutcomes = [...this.recentOutcomes, failed].slice(-RECENT_WINDOW);
			this.toolPrev = phase;
			toolSignal = phase;
		}

		this.resolved = resolvePhase(todoKind, toolSignal, this.resolved);
		const promptClass = classifyLatestUserMessage(context);
		let errorStreak = 0;
		for (let i = this.recentOutcomes.length - 1; i >= 0; i--) {
			if (!this.recentOutcomes[i]) break;
			errorStreak += 1;
		}
		const errors = this.recentOutcomes.filter(Boolean).length;
		const recentErrorRate = this.recentOutcomes.length > 0 ? errors / this.recentOutcomes.length : 0;

		const budget = getActiveRemainingBudget();
		const remainingBudgetFraction =
			remainingBudgetOverride !== undefined
				? remainingBudgetOverride
				: budget && budget.budgetMs > 0
					? Math.max(0, Math.min(1, budget.remainingMs() / budget.budgetMs))
					: undefined;

		return {
			phase: this.resolved?.phase,
			phaseSource: this.resolved?.source,
			taskClass: promptClass?.taskClass,
			taskConfidenceBand: promptClass?.confidenceBand,
			errorStreak,
			recentErrorRate,
			sameKeyFailure,
			editThrashCount: this.consecutiveEditsOnFile,
			distinctEditedFiles: this.editedFiles.size,
			parallelToolFanout,
			contextPressureRatio: estimateContextPressure(context, model),
			remainingBudgetFraction,
			recentCapRetryCount: countRecentCapRetries(context),
			family: resolveFrontierFamily(model),
			isSubagent: this.isSubagent,
		};
	}
}
