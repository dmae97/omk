/**
 * Spec 116 C1: `OMK_COMPACT_MASK_STALE_TOOL_OUTPUT` cache-stable observation masking.
 *
 * Replaces tool results older than the newest `keepRecent` results with a compact placeholder
 * on outbound provider requests only (never mutating the session file or stored history).
 * Masking advances in discrete `pollingStep` increments so the prompt prefix stays cache-stable
 * across intermediate turns.
 */

import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import {
	estimateContextPressurePercent,
	FrontierHarnessEngine,
	type FrontierModelRef,
	isFrontierHarnessEnabled,
} from "../frontier-harness/index.ts";
import { appendRunLog, RUN_LOG_DIR_ENV } from "../run-log.ts";
import { applyEconomy, isAnyTokenEconomyEnabled, type TokenEconomyModelRef } from "../token-economy/index.ts";
import { invalidateSessionReadDedupByToolCallIds, isReadDedupEnabled } from "../tools/read-dedup.ts";
import { isOverflowEmergencyShedEnabled, shedOversizedToolResults } from "./emergency-shed.ts";
import {
	collectKeptTailToolCallIds,
	type SessionBranchReader,
	withUnseenToolCallIds,
} from "./protected-tool-results.ts";
import { applyTieredObservationCompaction, isTieredCompactionEnabled } from "./tiered-observation-compaction.ts";

export { collectKeptTailToolCallIds, type SessionBranchReader } from "./protected-tool-results.ts";

export const COMPACT_MASK_STALE_ENV = "OMK_COMPACT_MASK_STALE_TOOL_OUTPUT";
export const COMPACTION_MASK_RUN_LOG = "compaction-mask";
export const DEFAULT_MASK_KEEP_RECENT = 5;
export const DEFAULT_MASK_POLLING_STEP = 5;

export interface ObservationMaskingPolicy {
	readonly keepRecent?: number;
	readonly pollingStep?: number;
}

export interface ObservationMaskStats {
	readonly maskedCount: number;
	readonly maskedBytes: number;
	readonly watermark: number;
}

export interface ObservationMaskProjection {
	readonly messages: AgentMessage[];
	readonly stats: ObservationMaskStats;
}

export function isObservationMaskingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[COMPACT_MASK_STALE_ENV]?.trim() === "1";
}

function measureTextContent(message: ToolResultMessage): { readonly bytes: number; readonly lines: number } {
	let bytes = 0;
	let lines = 0;
	let hasText = false;
	for (const block of message.content) {
		if (block.type !== "text") continue;
		hasText = true;
		bytes += Buffer.byteLength(block.text, "utf8");
		lines += block.text.length === 0 ? 0 : block.text.split("\n").length;
	}
	return { bytes, lines: hasText ? Math.max(1, lines) : 0 };
}

function maskPlaceholder(lines: number, bytes: number): string {
	return `[old tool output: ${lines} lines, ${bytes} bytes omitted; re-run to see]`;
}

function maskToolResultMessage(message: ToolResultMessage): {
	readonly message: ToolResultMessage;
	readonly savedBytes: number;
} {
	const { bytes, lines } = measureTextContent(message);
	if (bytes === 0) return { message, savedBytes: 0 };
	const placeholder = maskPlaceholder(lines, bytes);
	const placeholderBytes = Buffer.byteLength(placeholder, "utf8");
	if (bytes <= placeholderBytes) return { message, savedBytes: 0 };
	const nonText = message.content.filter((block) => block.type !== "text");
	const masked: ToolResultMessage = {
		...message,
		content: [{ type: "text", text: placeholder }, ...nonText],
	};
	return { message: masked, savedBytes: Math.max(0, bytes - placeholderBytes) };
}

/**
 * Pure cache-stable observation masking engine.
 * Caches masked copies per original message reference via WeakMap to avoid churn.
 */
export class ObservationMasker {
	private readonly maskedCache = new WeakMap<
		ToolResultMessage,
		{ readonly message: ToolResultMessage; readonly savedBytes: number }
	>();

	project(
		messages: AgentMessage[],
		options: {
			readonly policy?: ObservationMaskingPolicy;
			readonly protectedToolCallIds?: ReadonlySet<string>;
			readonly sessionId?: string | null;
			readonly env?: NodeJS.ProcessEnv;
		} = {},
	): ObservationMaskProjection {
		const env = options.env ?? process.env;
		if (!isObservationMaskingEnabled(env)) {
			return { messages, stats: { maskedCount: 0, maskedBytes: 0, watermark: 0 } };
		}

		const rawKeep = options.policy?.keepRecent ?? DEFAULT_MASK_KEEP_RECENT;
		const rawStep = options.policy?.pollingStep ?? DEFAULT_MASK_POLLING_STEP;
		const keepRecent = Number.isFinite(rawKeep) ? Math.max(1, Math.trunc(rawKeep)) : DEFAULT_MASK_KEEP_RECENT;
		const pollingStep = Number.isFinite(rawStep) ? Math.max(1, Math.trunc(rawStep)) : DEFAULT_MASK_POLLING_STEP;

		const toolResultIndices: number[] = [];
		for (let i = 0; i < messages.length; i++) {
			if (messages[i].role === "toolResult") toolResultIndices.push(i);
		}

		const excess = Math.max(0, toolResultIndices.length - keepRecent);
		// Quantize the masking frontier to multiples of pollingStep so the prefix stays cache-stable.
		const watermark = Math.floor(excess / pollingStep) * pollingStep;
		if (watermark === 0) {
			return { messages, stats: { maskedCount: 0, maskedBytes: 0, watermark: 0 } };
		}

		const protectedIds = options.protectedToolCallIds;
		const targetIndices = new Set(toolResultIndices.slice(0, watermark));
		let changed = false;
		let maskedCount = 0;
		let maskedBytes = 0;

		const projected = messages.map((msg, index) => {
			if (!targetIndices.has(index) || msg.role !== "toolResult") return msg;
			const toolMsg = msg as ToolResultMessage;
			if (toolMsg.isError) return msg;
			if (protectedIds?.has(toolMsg.toolCallId)) return msg;

			let entry = this.maskedCache.get(toolMsg);
			if (!entry) {
				entry = maskToolResultMessage(toolMsg);
				this.maskedCache.set(toolMsg, entry);
			}
			if (entry.message === toolMsg) return msg;
			changed = true;
			maskedCount += 1;
			maskedBytes += entry.savedBytes;
			return entry.message;
		});

		const stats: ObservationMaskStats = { maskedCount, maskedBytes, watermark };
		if (maskedCount > 0 && env[RUN_LOG_DIR_ENV]?.trim()) {
			try {
				appendRunLog(
					COMPACTION_MASK_RUN_LOG,
					{
						event: "compaction_mask",
						ts: new Date().toISOString(),
						sessionId: options.sessionId ?? null,
						maskedCount,
						maskedBytes,
						watermark,
					},
					{ env },
				);
			} catch {
				// Run-log errors must never affect request assembly.
			}
		}

		return { messages: changed ? projected : messages, stats };
	}
}

function syncEvictedReadsWithDedup(
	original: readonly AgentMessage[],
	projected: readonly AgentMessage[],
	sessionManager: SessionBranchReader,
	env: NodeJS.ProcessEnv,
): void {
	if (projected === original || !isReadDedupEnabled(env)) return;
	const evictedIds = new Set<string>();
	const len = Math.min(original.length, projected.length);
	for (let i = 0; i < len; i++) {
		const before = original[i];
		if (before === projected[i] || before.role !== "toolResult") continue;
		const toolMsg = before as ToolResultMessage;
		if (toolMsg.toolName === "read" && toolMsg.toolCallId) {
			evictedIds.add(toolMsg.toolCallId);
		}
	}
	if (evictedIds.size > 0) invalidateSessionReadDedupByToolCallIds(sessionManager, evictedIds);
}

/** Apply Spec 116 C1 observation masking and opt-in emergency overflow shedding on outbound context; no-op when flags are off. */
export function applySessionObservationMasking(
	masker: ObservationMasker,
	messages: AgentMessage[],
	sessionManager: SessionBranchReader,
	env: NodeJS.ProcessEnv = process.env,
	contextWindow?: number,
): AgentMessage[] {
	let current = messages;
	if (isObservationMaskingEnabled(env)) {
		const protectedToolCallIds = withUnseenToolCallIds(
			messages,
			collectKeptTailToolCallIds(sessionManager.getBranch()),
		);
		current = masker.project(current, {
			protectedToolCallIds,
			sessionId: sessionManager.getSessionId(),
			env,
		}).messages;
	}
	if (contextWindow && contextWindow > 0 && isOverflowEmergencyShedEnabled(env)) {
		current = shedOversizedToolResults(current, contextWindow, { env }).messages;
	}
	syncEvictedReadsWithDedup(messages, current, sessionManager, env);
	return current;
}

/** Above this share of the window, unseen results are compacted too, leaving room for the system prompt and reply. */
const UNSEEN_PROTECTION_MAX_PRESSURE_PERCENT = 75;

const frontierEngines = new WeakMap<ObservationMasker, FrontierHarnessEngine>();

/** Convenience wrapper for sdk.ts outbound context assembly (C1 masking + opt-in frontier pruning + emergency shed). */
export function applySessionOutboundContext(
	masker: ObservationMasker,
	messages: AgentMessage[],
	sessionManager: SessionBranchReader,
	model?: FrontierModelRef | TokenEconomyModelRef,
	env: NodeJS.ProcessEnv = process.env,
): AgentMessage[] {
	const maskEnabled = isObservationMaskingEnabled(env);
	const frontierEnabled = Boolean(model && isFrontierHarnessEnabled(env));
	const tieredEnabled = isTieredCompactionEnabled(env);
	const economyEnabled = isAnyTokenEconomyEnabled(env);
	const keptTail =
		maskEnabled || frontierEnabled || tieredEnabled || economyEnabled
			? collectKeptTailToolCallIds(sessionManager.getBranch())
			: undefined;
	const project = (protectedToolCallIds: ReadonlySet<string> | undefined): AgentMessage[] => {
		let projected = messages;
		if (maskEnabled) {
			projected = masker.project(projected, {
				protectedToolCallIds,
				sessionId: sessionManager.getSessionId(),
				env,
			}).messages;
		}
		if (economyEnabled) projected = applyEconomy(masker, projected, model, protectedToolCallIds, sessionManager, env);
		if (frontierEnabled && model) {
			let engine = frontierEngines.get(masker);
			if (!engine) {
				engine = new FrontierHarnessEngine();
				frontierEngines.set(masker, engine);
			}
			projected = engine.projectContext(projected, model, {
				protectedToolCallIds,
				sessionId: sessionManager.getSessionId(),
				env,
			}).messages;
		}
		if (tieredEnabled) {
			projected = applyTieredObservationCompaction(projected, { env, protectedToolCallIds }).messages;
		}
		return projected;
	};
	const withUnseen = maskEnabled || tieredEnabled ? withUnseenToolCallIds(messages, keptTail) : keptTail;
	let current = project(withUnseen);
	if (withUnseen !== keptTail && model?.contextWindow) {
		const pressure = estimateContextPressurePercent(current, model.contextWindow);
		if (pressure !== undefined && pressure >= UNSEEN_PROTECTION_MAX_PRESSURE_PERCENT) current = project(keptTail);
	}
	if (model?.contextWindow && model.contextWindow > 0 && isOverflowEmergencyShedEnabled(env)) {
		current = shedOversizedToolResults(current, model.contextWindow, { env }).messages;
	}
	syncEvictedReadsWithDedup(messages, current, sessionManager, env);
	return current;
}
