import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { HARNESS_PARETO_DEFAULTS } from "../harness-loop/defaults.ts";
import { normalizeVerifySignature } from "../harness-loop/stall-evaluator.ts";
import { spillTier3BulkStdout } from "../tools/tier3-obs-spill.ts";
import {
	capFailureText,
	collectToolCallMeta,
	extractText,
	isInvariantMessage,
	replaceTextContent,
} from "./tiered-observation-helpers.ts";

export const TIERED_COMPACTION_ENV = "OMK_TIERED_COMPACTION";

export type ObservationTier =
	| "TIER_0_INVARIANT"
	| "TIER_1_ACTIVE_FAILURE"
	| "TIER_2_SUPERSEDED_READ"
	| "TIER_3_BULK_STDOUT";

export interface TieredCompactionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly obsDir?: string;
	readonly protectedToolCallIds?: ReadonlySet<string>;
	readonly resolvedFailureSignatures?: ReadonlySet<string>;
	readonly failureMaxTokens?: number;
	readonly bulkThresholdBytes?: number;
}

export interface TieredCompactionStats {
	readonly pinnedInvariants: number;
	readonly tombstonedFailures: number;
	readonly cappedFailures: number;
	readonly foldedSupersededReads: number;
	readonly spilledBulkOutputs: number;
	readonly savedBytes: number;
}

export interface TieredCompactionResult {
	readonly messages: AgentMessage[];
	readonly stats: TieredCompactionStats;
	readonly tiersByMessageIndex: ReadonlyMap<number, ObservationTier>;
}

export function isTieredCompactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[TIERED_COMPACTION_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

const MUTATING_TOOLS: ReadonlySet<string> = new Set(["edit", "apply_patch", "str_replace", "write"]);

/**
 * 4-Tier deterministic observation memory operator.
 * Pins TIER_0 invariants, caps/tombstones TIER_1 failures only when a matching verification command
 * later passes (never on unrelated commands like `ls`), folds TIER_2 reads only when edited or re-read
 * on the same offset/limit range, and spills TIER_3 bulk stdout >3 KB.
 */
export function applyTieredObservationCompaction(
	messages: readonly AgentMessage[],
	options: TieredCompactionOptions = {},
): TieredCompactionResult {
	const rawFailureMax = options.failureMaxTokens ?? HARNESS_PARETO_DEFAULTS.TIER1_FAILURE_MAX_TOKENS;
	const failureMaxTokens = Number.isFinite(rawFailureMax)
		? Math.max(64, Math.trunc(rawFailureMax))
		: HARNESS_PARETO_DEFAULTS.TIER1_FAILURE_MAX_TOKENS;
	const rawBulkThreshold = options.bulkThresholdBytes ?? HARNESS_PARETO_DEFAULTS.TIER3_BULK_STDOUT_BYTES;
	const bulkThresholdBytes = Number.isFinite(rawBulkThreshold)
		? Math.max(512, Math.trunc(rawBulkThreshold))
		: HARNESS_PARETO_DEFAULTS.TIER3_BULK_STDOUT_BYTES;
	const callIndex = collectToolCallMeta(messages);

	const lastEditTurnByPath = new Map<string, number>();
	const lastReadTurnByRange = new Map<string, number>();
	const lastFullReadTurnByPath = new Map<string, number>();
	const lastVerifyPassByKey = new Map<string, number>();

	for (let i = 0; i < messages.length; i += 1) {
		const msg = messages[i];
		if (msg.role !== "toolResult") continue;
		const toolMsg = msg as ToolResultMessage;
		const meta = callIndex.get(toolMsg.toolCallId);
		const turn = meta?.turn ?? i + 1;
		if (meta && !toolMsg.isError && MUTATING_TOOLS.has(toolMsg.toolName)) {
			for (const p of meta.paths) lastEditTurnByPath.set(p, turn);
		}
		if (meta?.readRangeKey && !toolMsg.isError && toolMsg.toolName === "read") {
			lastReadTurnByRange.set(meta.readRangeKey, turn);
			if (meta.isFullRead && meta.path) lastFullReadTurnByPath.set(meta.path, turn);
		}
		if (toolMsg.toolName === "bash" && !toolMsg.isError && meta?.commandKey) {
			lastVerifyPassByKey.set(meta.commandKey, turn);
		}
	}

	const tiersByMessageIndex = new Map<number, ObservationTier>();
	let pinnedInvariants = 0;
	let tombstonedFailures = 0;
	let cappedFailures = 0;
	let foldedSupersededReads = 0;
	let spilledBulkOutputs = 0;
	let savedBytes = 0;

	const projected = messages.map((msg, index): AgentMessage => {
		if (isInvariantMessage(msg)) {
			tiersByMessageIndex.set(index, "TIER_0_INVARIANT");
			pinnedInvariants += 1;
			return msg;
		}
		if (msg.role !== "toolResult") return msg;

		const toolMsg = msg as ToolResultMessage;
		if (options.protectedToolCallIds?.has(toolMsg.toolCallId)) {
			tiersByMessageIndex.set(index, "TIER_0_INVARIANT");
			pinnedInvariants += 1;
			return toolMsg;
		}
		const rawText = extractText(toolMsg);
		const originalBytes = Buffer.byteLength(rawText, "utf8");
		const meta = callIndex.get(toolMsg.toolCallId);
		const turn = meta?.turn ?? index + 1;

		if (toolMsg.isError) {
			tiersByMessageIndex.set(index, "TIER_1_ACTIVE_FAILURE");
			const sig = normalizeVerifySignature(rawText);
			const matchedPassTurn = meta?.commandKey ? (lastVerifyPassByKey.get(meta.commandKey) ?? 0) : 0;
			const clearedLater =
				options.resolvedFailureSignatures?.has(sig) === true ||
				(toolMsg.toolName === "bash" && matchedPassTurn > turn);
			if (clearedLater) {
				const tombstone = `[TIER_1_RESOLVED: failure sig=${sig} cleared at turn #${Math.max(matchedPassTurn, turn)}]`;
				tombstonedFailures += 1;
				savedBytes += Math.max(0, originalBytes - Buffer.byteLength(tombstone, "utf8"));
				return replaceTextContent(toolMsg, tombstone);
			}
			const capped = capFailureText(rawText, failureMaxTokens);
			if (capped !== rawText) {
				cappedFailures += 1;
				savedBytes += Math.max(0, originalBytes - Buffer.byteLength(capped, "utf8"));
				return replaceTextContent(toolMsg, capped);
			}
			return toolMsg;
		}

		if (toolMsg.toolName === "read" && meta?.path) {
			const editTurn = lastEditTurnByPath.get(meta.path) ?? 0;
			const sameRangeReadTurn = meta.readRangeKey ? (lastReadTurnByRange.get(meta.readRangeKey) ?? 0) : 0;
			const fullReadTurn = lastFullReadTurnByPath.get(meta.path) ?? 0;
			const newerReadTurn = Math.max(sameRangeReadTurn, fullReadTurn);
			const supersededByEdit = editTurn > turn;
			const supersededByReread = newerReadTurn > turn;
			if (supersededByEdit || supersededByReread) {
				tiersByMessageIndex.set(index, "TIER_2_SUPERSEDED_READ");
				const newerTurn = Math.max(editTurn, newerReadTurn);
				const kind = editTurn >= newerReadTurn ? "edit" : "read";
				const pointer = `[Superseded by turn #${newerTurn} ${kind}: ${meta.path}]`;
				if (Buffer.byteLength(pointer, "utf8") < originalBytes) {
					foldedSupersededReads += 1;
					savedBytes += originalBytes - Buffer.byteLength(pointer, "utf8");
					return replaceTextContent(toolMsg, pointer);
				}
			}
		}

		if (originalBytes > bulkThresholdBytes) {
			tiersByMessageIndex.set(index, "TIER_3_BULK_STDOUT");
			const spilled = spillTier3BulkStdout(rawText, {
				thresholdBytes: bulkThresholdBytes,
				obsDir: options.obsDir,
			});
			if (spilled.spilled) {
				spilledBulkOutputs += 1;
				savedBytes += Math.max(0, originalBytes - Buffer.byteLength(spilled.content, "utf8"));
				return replaceTextContent(toolMsg, spilled.content);
			}
		}

		return toolMsg;
	});

	return {
		messages: projected,
		stats: {
			pinnedInvariants,
			tombstonedFailures,
			cappedFailures,
			foldedSupersededReads,
			spilledBulkOutputs,
			savedBytes,
		},
		tiersByMessageIndex,
	};
}
