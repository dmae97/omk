import { createHash } from "node:crypto";
import type { AgentMessage } from "omk-agent-core";
import type { ModelMorphFamily } from "omk-protocol";
import { HARNESS_PARETO_DEFAULTS } from "../harness-loop/defaults.ts";
import { type MorphModelRef, resolveModelMorphFamily } from "./model-family.ts";

export const CROSS_PROVIDER_HANDOFF_ENV = "OMK_CROSS_PROVIDER_HANDOFF";
export const HANDOFF_PACKET_SCHEMA_VERSION = "omk.handoff-packet.v1" as const;
export const HANDOFF_PACKET_MAX_TOKENS = HARNESS_PARETO_DEFAULTS.HANDOFF_PACKET_MAX_TOKENS;

export interface FailedAttemptDigest {
	readonly hash: string;
	readonly summary: string;
}

export interface CrossProviderHandoffInput {
	readonly fromModel: MorphModelRef;
	readonly toModel: MorphModelRef;
	readonly goalInvariants: readonly string[];
	readonly gitDiffStat: string;
	readonly failedAttemptHashes: readonly FailedAttemptDigest[];
	readonly lastVerifyStderr: string;
	readonly rawHistoryTokens?: number;
	readonly maxTokens?: number;
}

export interface CrossProviderHandoffPacket {
	readonly schemaVersion: typeof HANDOFF_PACKET_SCHEMA_VERSION;
	readonly fromFamily: ModelMorphFamily;
	readonly toFamily: ModelMorphFamily;
	readonly packetText: string;
	readonly estimatedTokens: number;
	readonly rawHistoryTokens?: number;
	readonly prefillSavingsRatio?: number;
	readonly digest: string;
}

export function isCrossProviderHandoffEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[CROSS_PROVIDER_HANDOFF_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

export function estimateTextTokens(text: string): number {
	return text.length === 0 ? 0 : Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

/** True when switching between different providers or edit-dialect model families. */
export function shouldCompileHandoff(
	fromModel: MorphModelRef | undefined,
	toModel: MorphModelRef | undefined,
): boolean {
	if (!fromModel || !toModel) return false;
	const fromProvider = fromModel.provider?.trim().toLowerCase() ?? "";
	const toProvider = toModel.provider?.trim().toLowerCase() ?? "";
	if (fromProvider && toProvider && fromProvider !== toProvider) return true;
	return resolveModelMorphFamily(fromModel) !== resolveModelMorphFamily(toModel);
}

const ERROR_FRAME_RE = /(error|fail|assert|panic|exception|traceback|at\s+)/i;

function extractCoreStderrStack(stderr: string, maxChars: number): string {
	const lines = stderr
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l) => l.trim().length > 0);
	const focused = lines.filter((line) => ERROR_FRAME_RE.test(line));
	const chosen = focused.length > 0 ? focused.slice(0, 12) : lines.slice(-12);
	const joined = chosen.join("\n");
	return joined.length <= maxChars ? joined : `${joined.slice(0, Math.max(0, maxChars - 16))}\n...[truncated]`;
}

function clipBlock(text: string, maxChars: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	if (maxChars <= 16) return trimmed.slice(0, Math.max(0, maxChars));
	return `${trimmed.slice(0, maxChars - 14)}...[truncated]`;
}

/**
 * Deterministically compile a <1,800-token state packet for cross-provider model switches.
 * Preserves TIER_0 goal invariants first, then latest verify stderr stack, git diff --stat,
 * and failed attempt hashes so the target provider avoids full cold-prefill history replay.
 */
export function compileCrossProviderHandoffPacket(input: CrossProviderHandoffInput): CrossProviderHandoffPacket {
	const maxTokens = Math.max(256, Math.trunc(input.maxTokens ?? HANDOFF_PACKET_MAX_TOKENS));
	const charBudget = maxTokens * 4;
	const fromFamily = resolveModelMorphFamily(input.fromModel);
	const toFamily = resolveModelMorphFamily(input.toModel);

	const header = `<cross_provider_handoff schema="${HANDOFF_PACKET_SCHEMA_VERSION}" from="${input.fromModel.provider ?? "unknown"}/${input.fromModel.id ?? "unknown"}" to="${input.toModel.provider ?? "unknown"}/${input.toModel.id ?? "unknown"}" from_family="${fromFamily}" to_family="${toFamily}">`;
	const footer = "</cross_provider_handoff>";

	const invariants = input.goalInvariants
		.map((item) => item.trim())
		.filter((item) => item.length > 0)
		.map((item) => `- ${item}`)
		.join("\n");
	const invariantsBlock =
		invariants.length > 0
			? `[GOAL_INVARIANTS]\n${clipBlock(invariants, Math.floor(charBudget * 0.35))}`
			: "[GOAL_INVARIANTS]\n(none)";

	const remainingAfterHeader = Math.max(256, charBudget - header.length - footer.length - invariantsBlock.length - 64);
	const stderrBudget = Math.floor(remainingAfterHeader * 0.45);
	const diffBudget = Math.floor(remainingAfterHeader * 0.3);
	const failedBudget = Math.max(120, remainingAfterHeader - stderrBudget - diffBudget);

	const stderrCore = extractCoreStderrStack(input.lastVerifyStderr, stderrBudget);
	const diffStat = clipBlock(input.gitDiffStat || "(clean working tree)", diffBudget);

	const failedLines: string[] = [];
	let failedChars = 0;
	for (const item of input.failedAttemptHashes) {
		const line = `- ${item.hash}: ${item.summary.replace(/\s+/g, " ").trim().slice(0, 120)}`;
		if (failedChars + line.length + 1 > failedBudget) break;
		failedLines.push(line);
		failedChars += line.length + 1;
	}
	const failedBlock = failedLines.length > 0 ? failedLines.join("\n") : "(none)";

	let packetText = [
		header,
		invariantsBlock,
		`[GIT_DIFF_STAT]\n${diffStat}`,
		`[FAILED_ATTEMPTS]\n${failedBlock}`,
		`[LAST_VERIFY_STDERR]\n${stderrCore || "(none)"}`,
		footer,
	].join("\n");

	if (estimateTextTokens(packetText) > maxTokens) {
		const allowedInner = Math.max(64, maxTokens * 4 - header.length - footer.length - 4);
		const inner = packetText.slice(header.length + 1, packetText.length - footer.length - 1);
		packetText = `${header}\n${clipBlock(inner, allowedInner)}\n${footer}`;
	}

	const estimatedTokens = estimateTextTokens(packetText);
	const rawHistoryTokens = input.rawHistoryTokens;
	const prefillSavingsRatio =
		rawHistoryTokens && rawHistoryTokens > 0
			? Number(Math.max(0, 1 - estimatedTokens / rawHistoryTokens).toFixed(4))
			: undefined;
	const digest = createHash("sha256").update(packetText).digest("hex").slice(0, 16);

	return {
		schemaVersion: HANDOFF_PACKET_SCHEMA_VERSION,
		fromFamily,
		toFamily,
		packetText,
		estimatedTokens,
		...(rawHistoryTokens !== undefined ? { rawHistoryTokens } : {}),
		...(prefillSavingsRatio !== undefined ? { prefillSavingsRatio } : {}),
		digest,
	};
}

/** Build minimal replacement context messages for the target provider using the compiled handoff packet. */
export function buildHandoffContextMessages(
	packet: CrossProviderHandoffPacket,
	latestUserPrompt?: string,
	timestamp = 0,
): AgentMessage[] {
	const text = latestUserPrompt?.trim()
		? `${packet.packetText}\n\n[ACTIVE_REQUEST]\n${latestUserPrompt.trim()}`
		: packet.packetText;
	return [
		{
			role: "user",
			content: [{ type: "text", text }],
			timestamp,
		},
	];
}
