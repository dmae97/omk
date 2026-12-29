/**
 * Runtime engine for OMK's opt-in frontier model harnesses (`OMK_FRONTIER_HARNESS=1`).
 *
 * Provides:
 * 1. Idempotent `<frontier_harness family="...">` system-prompt block assembly.
 * 2. Cache-stable, non-mutating, pressure-triggered outbound tool-result pruning that
 *    preserves the newest `keepRecentToolResults` results, all error results, non-text blocks,
 *    and toolCall/toolResult ID pairs.
 * 3. Unified optional operator playbook loader (`~/.omk/agent/<family>.md`, capped at 24 KB).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { getAgentDir } from "../../config.ts";
import { appendRunLog, RUN_LOG_DIR_ENV } from "../run-log.ts";
import { pruneToolResultByCodePoints } from "./codepoint-prune.ts";
import {
	isFrontierHarnessEnabled,
	resolveEffectiveFrontierPruning,
	resolveFrontierHarness,
	resolveFrontierModelTier,
} from "./frontier-harness-resolver.ts";
import {
	FRONTIER_HARNESS_RUN_LOG,
	FRONTIER_PLAYBOOK_MAX_APPEND_CHARS,
	type FrontierFamilyId,
	type FrontierHarnessProfile,
	type FrontierModelRef,
	type FrontierModelTier,
	type FrontierProjectionStats,
} from "./frontier-harness-types.ts";

interface CachedProjection {
	readonly family: FrontierFamilyId;
	readonly tier: FrontierModelTier;
	readonly texts: readonly string[];
	readonly blockCount: number;
	readonly message: ToolResultMessage;
	readonly savedCodePoints: number;
}

function collectTextRefs(message: ToolResultMessage): readonly string[] {
	const texts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text") texts.push(block.text);
	}
	return texts;
}

function sameTextRefs(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function estimateContextPressurePercent(
	messages: readonly AgentMessage[],
	contextWindow: number,
): number | undefined {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
	let chars = 0;
	for (const msg of messages) {
		const content = (msg as { content?: unknown }).content;
		if (typeof content === "string") {
			chars += content.length;
		} else if (Array.isArray(content)) {
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				const item = block as Record<string, unknown>;
				if (item.type === "text" && typeof item.text === "string") chars += item.text.length;
				else if (item.type === "thinking" && typeof item.thinking === "string") chars += item.thinking.length;
				else if (item.type === "toolCall") {
					chars += String(item.name ?? "").length + JSON.stringify(item.arguments ?? {}).length;
				} else if (item.type === "image") chars += 4800;
			}
		}
	}
	return (Math.ceil(chars / 4) / contextWindow) * 100;
}

/**
 * Append the family-specific `<frontier_harness>` block idempotently.
 * Avoids duplicating `<model_harness id="deepseek_harness">` or `<model_preset id="gpt-6-astra">`.
 */
export function formatFrontierHarnessPrompt(profile: FrontierHarnessProfile, systemPrompt: string): string {
	const tag = `<frontier_harness family="${profile.id}">`;
	if (systemPrompt.includes(tag)) return systemPrompt;

	const superseded = profile.skipFullBlockIfPromptContains?.some((marker) => systemPrompt.includes(marker)) ?? false;
	if (superseded) {
		if (!profile.compactRuntimeNote) return systemPrompt;
		return `${systemPrompt}\n\n${tag}\n- ${profile.compactRuntimeNote}\n</frontier_harness>`;
	}
	return `${systemPrompt}\n\n${tag}\n${profile.guidelines.map((line) => `- ${line}`).join("\n")}\n</frontier_harness>`;
}

/**
 * Load `~/.omk/agent/<family>.md` when `OMK_FRONTIER_HARNESS=1` is enabled.
 * Returns `undefined` when the flag is off, the model is unmapped, or the file is absent/empty.
 */
export function loadFrontierPlaybookAppend(
	model: FrontierModelRef | undefined,
	options: {
		readonly agentDir?: string;
		readonly env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;
	} = {},
): string | undefined {
	const env = options.env ?? process.env;
	if (!isFrontierHarnessEnabled(env)) return undefined;
	const profile = resolveFrontierHarness(model);
	if (!profile) return undefined;
	const path = join(options.agentDir ?? getAgentDir(), profile.playbookFilename);
	if (!existsSync(path)) return undefined;
	try {
		let text = readFileSync(path, "utf-8").trim();
		if (text.length === 0) return undefined;
		if (text.length > FRONTIER_PLAYBOOK_MAX_APPEND_CHARS) {
			text = `${text.slice(0, FRONTIER_PLAYBOOK_MAX_APPEND_CHARS)}\n\n[... ${profile.playbookFilename} truncated for system prompt; full file: ${path}]`;
		}
		return text;
	} catch {
		return undefined;
	}
}

/** Cache-stable, non-mutating outbound context projector keyed per frontier model family. */
export class FrontierHarnessEngine {
	private readonly projections = new WeakMap<ToolResultMessage, CachedProjection>();

	projectContext(
		messages: AgentMessage[],
		model: FrontierModelRef | undefined,
		options: {
			readonly pressurePercent?: number | null;
			readonly protectedToolCallIds?: ReadonlySet<string>;
			readonly sessionId?: string | null;
			readonly env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;
		} = {},
	): { readonly messages: AgentMessage[]; readonly stats: FrontierProjectionStats } {
		const env = options.env ?? process.env;
		if (!isFrontierHarnessEnabled(env)) {
			return { messages, stats: { family: null, prunedCount: 0, savedCodePoints: 0 } };
		}
		const profile = resolveFrontierHarness(model);
		if (!profile) {
			return { messages, stats: { family: null, prunedCount: 0, savedCodePoints: 0 } };
		}

		const tier = resolveFrontierModelTier(model);
		const pruning = resolveEffectiveFrontierPruning(profile, model);
		const explicitPressure = options.pressurePercent;
		const pressure =
			typeof explicitPressure === "number" && Number.isFinite(explicitPressure)
				? explicitPressure
				: model?.contextWindow
					? estimateContextPressurePercent(messages, model.contextWindow)
					: undefined;
		const underPressure =
			typeof pressure === "number" && Number.isFinite(pressure) && pressure >= pruning.pressureThresholdPercent;

		const toolResultIndices: number[] = [];
		for (let i = 0; i < messages.length; i++) {
			if (messages[i].role === "toolResult") toolResultIndices.push(i);
		}
		const protectedTailStart = Math.max(0, toolResultIndices.length - pruning.keepRecentToolResults);
		const eligibleIndices = new Set(toolResultIndices.slice(0, protectedTailStart));

		const protectedIds = options.protectedToolCallIds;
		const marker = `\n\n[frontier_harness:${profile.id}: older tool result middle omitted; original retained in session history]\n\n`;
		let changed = false;
		let prunedCount = 0;
		let savedCodePoints = 0;

		const projected = messages.map((msg, index) => {
			if (!eligibleIndices.has(index) || msg.role !== "toolResult") return msg;
			const toolMsg = msg as ToolResultMessage;
			if (toolMsg.isError) return msg;
			if (protectedIds?.has(toolMsg.toolCallId)) return msg;

			const cached = this.projections.get(toolMsg);
			const texts = collectTextRefs(toolMsg);
			if (
				cached &&
				cached.family === profile.id &&
				cached.tier === tier &&
				cached.blockCount === toolMsg.content.length &&
				sameTextRefs(cached.texts, texts)
			) {
				changed = true;
				prunedCount += 1;
				savedCodePoints += cached.savedCodePoints;
				return cached.message;
			}
			if (!underPressure) return msg;

			const pruned = pruneToolResultByCodePoints(toolMsg, {
				minCodePoints: pruning.minCodePoints,
				headCodePoints: pruning.headCodePoints,
				tailCodePoints: pruning.tailCodePoints,
				marker,
			});
			if (pruned.message === toolMsg) return msg;
			this.projections.set(toolMsg, {
				family: profile.id,
				tier,
				texts,
				blockCount: toolMsg.content.length,
				message: pruned.message,
				savedCodePoints: pruned.savedCodePoints,
			});
			changed = true;
			prunedCount += 1;
			savedCodePoints += pruned.savedCodePoints;
			return pruned.message;
		});

		const stats: FrontierProjectionStats = { family: profile.id, tier, prunedCount, savedCodePoints };
		if (prunedCount > 0 && env[RUN_LOG_DIR_ENV]?.trim()) {
			try {
				appendRunLog(
					FRONTIER_HARNESS_RUN_LOG,
					{
						event: "frontier_prune",
						ts: new Date().toISOString(),
						sessionId: options.sessionId ?? null,
						family: profile.id,
						tier,
						prunedCount,
						savedCodePoints,
					},
					{ env: env as NodeJS.ProcessEnv },
				);
			} catch {
				// Run-log failures must never disturb request assembly.
			}
		}

		return { messages: changed ? projected : messages, stats };
	}
}
