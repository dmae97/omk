/**
 * Spec 116 C1: `OMK_COMPACT_MASK_STALE_TOOL_OUTPUT` cache-stable observation masking.
 *
 * Replaces tool results older than the newest `keepRecent` results with a compact placeholder
 * on outbound provider requests only (never mutating the session file or stored history).
 * Masking advances in discrete `pollingStep` increments so the prompt prefix stays cache-stable
 * across intermediate turns.
 */

import type { AgentMessage } from "omk-agent-core";
import type { Api, Model, ToolResultMessage } from "omk-ai";
import { FrontierHarnessEngine, type FrontierModelRef, isFrontierHarnessEnabled } from "../frontier-harness/index.ts";
import { appendRunLog, RUN_LOG_DIR_ENV } from "../run-log.ts";
import { invalidateSessionReadDedupByToolCallIds, isReadDedupEnabled } from "../tools/read-dedup.ts";
import { AgedResultFolder } from "./aged-result-folding.ts";
import { isOverflowEmergencyShedEnabled, shedOversizedToolResults } from "./emergency-shed.ts";
import { isTieredCompactionEnabled } from "./tiered-compaction-flag.ts";
import { type ToolResultPlaceholder, toolResultPlaceholder } from "./tool-result-placeholder.ts";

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

/**
 * Pure cache-stable observation masking engine.
 * Caches masked copies per original message reference via WeakMap to avoid churn.
 */
export class ObservationMasker {
	private readonly maskedCache = new WeakMap<ToolResultMessage, ToolResultPlaceholder>();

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
				entry = toolResultPlaceholder(toolMsg);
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

export interface SessionBranchReader {
	getBranch(): readonly {
		readonly type: string;
		readonly id: string;
		readonly firstKeptEntryId?: string;
		readonly message?: { readonly role?: string; readonly toolCallId?: string };
	}[];
	getSessionId(): string;
}

function latestCompactionIndex(branch: ReturnType<SessionBranchReader["getBranch"]>): number {
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") return i;
	}
	return -1;
}

/** Collect toolCallIds inside the latest compaction's kept tail so C1 never masks them. */
export function collectKeptTailToolCallIds(
	branch: ReturnType<SessionBranchReader["getBranch"]>,
): ReadonlySet<string> | undefined {
	const compactionIdx = latestCompactionIndex(branch);
	if (compactionIdx < 0) return undefined;
	const firstKeptId = branch[compactionIdx].firstKeptEntryId;
	if (!firstKeptId) return undefined;
	const ids = new Set<string>();
	let inKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = branch[i];
		if (entry.id === firstKeptId) inKept = true;
		if (inKept && entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolCallId) {
			ids.add(entry.message.toolCallId);
		}
	}
	return ids.size > 0 ? ids : undefined;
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
		const protectedToolCallIds = collectKeptTailToolCallIds(sessionManager.getBranch());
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

/** Requests answered since the latest compaction. */
function requestsSinceCompaction(branch: ReturnType<SessionBranchReader["getBranch"]>): number {
	return branch.slice(latestCompactionIndex(branch) + 1).filter((entry) => entry.message?.role === "assistant").length;
}

const frontierEngines = new WeakMap<ObservationMasker, FrontierHarnessEngine>();
const agedResultFolders = new WeakMap<ObservationMasker, AgedResultFolder>();

/**
 * Outbound context assembly for sdk.ts: C1 masking, opt-in frontier pruning, aged-result folding
 * (`OMK_TIERED_COMPACTION`) and the emergency shed.
 */
export function applySessionOutboundContext(
	masker: ObservationMasker,
	messages: AgentMessage[],
	sessionManager: SessionBranchReader,
	model?: FrontierModelRef & Partial<Pick<Model<Api>, "api" | "cost">>,
	env: NodeJS.ProcessEnv = process.env,
): AgentMessage[] {
	const maskEnabled = isObservationMaskingEnabled(env);
	const frontierEnabled = Boolean(model && isFrontierHarnessEnabled(env));
	const tieredEnabled = isTieredCompactionEnabled(env);
	const branch = maskEnabled || frontierEnabled || tieredEnabled ? sessionManager.getBranch() : [];
	const protectedToolCallIds = collectKeptTailToolCallIds(branch);
	let current = messages;
	if (maskEnabled) {
		current = masker.project(current, {
			protectedToolCallIds,
			sessionId: sessionManager.getSessionId(),
			env,
		}).messages;
	}
	if (frontierEnabled && model) {
		let engine = frontierEngines.get(masker);
		if (!engine) {
			engine = new FrontierHarnessEngine();
			frontierEngines.set(masker, engine);
		}
		current = engine.projectContext(current, model, {
			protectedToolCallIds,
			sessionId: sessionManager.getSessionId(),
			env,
		}).messages;
	}
	if (tieredEnabled) {
		let folder = agedResultFolders.get(masker);
		if (!folder) {
			folder = new AgedResultFolder();
			agedResultFolders.set(masker, folder);
		}
		current = folder.project(current, {
			model,
			keptTail: protectedToolCallIds && {
				toolCallIds: protectedToolCallIds,
				requestsSince: requestsSinceCompaction(branch),
			},
			env,
		});
	}
	if (model?.contextWindow && model.contextWindow > 0 && isOverflowEmergencyShedEnabled(env)) {
		current = shedOversizedToolResults(current, model.contextWindow, { env }).messages;
	}
	syncEvictedReadsWithDedup(messages, current, sessionManager, env);
	return current;
}
