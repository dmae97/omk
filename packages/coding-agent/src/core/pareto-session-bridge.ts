import { execFileSync } from "node:child_process";
import type { AgentMessage, AgentTool } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { filterToolsForCore4Turn, isCore4LazySchemaEnabled } from "./core4-lazy-schema.ts";
import { normalizeVerifySignature } from "./harness-loop/stall-evaluator.ts";
import {
	buildHandoffContextMessages,
	type CrossProviderHandoffPacket,
	compileCrossProviderHandoffPacket,
	estimateTextTokens,
	type FailedAttemptDigest,
	isCrossProviderHandoffEnabled,
	shouldCompileHandoff,
} from "./tool-morphing/cross-provider-handoff.ts";
import { type MorphModelRef, resolveModelMorphFamily, resolveMorphDialectSpec } from "./tool-morphing/model-family.ts";
import { createMorphedEditToolDefinition, isToolMorphingEnabled } from "./tool-morphing/tool-morph-adapter.ts";
import { wrapToolDefinition } from "./tools/tool-definition-wrapper.ts";

/**
 * Runtime turn-level tool morphing and Core-4 lazy tool filtering.
 * Returns `tools` unchanged when both opt-in flags are off (G0 parity).
 */
export function morphAndFilterToolsForTurn(options: {
	readonly tools: readonly AgentTool[];
	readonly cwd: string;
	readonly model: MorphModelRef | undefined;
	readonly activatedToolNames?: ReadonlySet<string>;
	readonly env?: NodeJS.ProcessEnv;
}): AgentTool[] {
	const env = options.env ?? process.env;
	const morphOn = isToolMorphingEnabled(env);
	const core4On = isCore4LazySchemaEnabled(env);
	if (!morphOn && !core4On) return [...options.tools];

	const family = resolveModelMorphFamily(options.model);
	const dialect = resolveMorphDialectSpec(options.model);
	let current = [...options.tools];

	if (morphOn) {
		const morphed = wrapToolDefinition(createMorphedEditToolDefinition(options.cwd, family));
		const hasEdit = current.some((tool) => tool.name === "edit");
		if (hasEdit) {
			current = current.filter((tool) => tool.name !== "edit" && tool.name !== morphed.name);
			current.push(morphed);
		}
	}

	if (core4On) {
		current = filterToolsForCore4Turn(current, options.activatedToolNames, morphOn ? dialect.toolName : "edit");
	}
	return current;
}

function estimateMessagesTokens(messages: readonly AgentMessage[]): number {
	let textChars = 0;
	for (const msg of messages) {
		const content = (msg as { content?: unknown }).content;
		if (typeof content === "string") textChars += content.length;
		else if (Array.isArray(content)) {
			for (const block of content) {
				if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
					textChars += (block as { text: string }).text.length;
				}
			}
		}
	}
	return Math.ceil(textChars / 4);
}

function readGitDiffStat(cwd: string): string {
	try {
		return execFileSync("git", ["diff", "--stat", "HEAD"], {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 3_000,
		}).trim();
	} catch {
		return "";
	}
}

function extractHandoffSignals(messages: readonly AgentMessage[]): {
	readonly goalInvariants: string[];
	readonly failedAttempts: FailedAttemptDigest[];
	readonly lastVerifyStderr: string;
} {
	const goalInvariants: string[] = [];
	const failedAttempts: FailedAttemptDigest[] = [];
	let lastVerifyStderr = "";

	for (const msg of messages) {
		if (msg.role === "user") {
			const content = (msg as { content?: unknown }).content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content
								.filter((b): b is { type: "text"; text: string } =>
									Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
								)
								.map((b) => b.text)
								.join("\n")
						: "";
			if (/\/goal\b|--lock-tests|AGENTS\.md/.test(text) && goalInvariants.length < 4) {
				goalInvariants.push(text.trim().slice(0, 240));
			}
		} else if (msg.role === "toolResult") {
			const tr = msg as ToolResultMessage;
			if (!tr.isError) continue;
			const errText = tr.content
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			if (!errText.trim()) continue;
			lastVerifyStderr = errText;
			failedAttempts.push({
				hash: normalizeVerifySignature(errText),
				summary: errText.split("\n")[0]?.trim().slice(0, 100) ?? "tool error",
			});
		}
	}
	return { goalInvariants, failedAttempts: failedAttempts.slice(-8), lastVerifyStderr };
}

/**
 * Compile a bounded Cross-Provider State Handoff Packet on mid-session model switches
 * when `OMK_CROSS_PROVIDER_HANDOFF=1` (or `OMK_PARETO_HARNESS=1`).
 */
export function applyCrossProviderHandoffOnModelSwitch(options: {
	readonly previousModel: MorphModelRef | undefined;
	readonly nextModel: MorphModelRef;
	readonly messages: readonly AgentMessage[];
	readonly cwd: string;
	readonly env?: NodeJS.ProcessEnv;
}): { readonly packet: CrossProviderHandoffPacket; readonly nextMessages: AgentMessage[] } | undefined {
	const env = options.env ?? process.env;
	if (!isCrossProviderHandoffEnabled(env)) return undefined;
	if (!shouldCompileHandoff(options.previousModel, options.nextModel)) return undefined;
	if (options.messages.length === 0) return undefined;

	const rawHistoryTokens = estimateMessagesTokens(options.messages);
	if (rawHistoryTokens <= estimateTextTokens("") + 1_800) return undefined;

	const signals = extractHandoffSignals(options.messages);
	const packet = compileCrossProviderHandoffPacket({
		fromModel: options.previousModel!,
		toModel: options.nextModel,
		goalInvariants: signals.goalInvariants,
		gitDiffStat: readGitDiffStat(options.cwd),
		failedAttemptHashes: signals.failedAttempts,
		lastVerifyStderr: signals.lastVerifyStderr,
		rawHistoryTokens,
	});
	return { packet, nextMessages: buildHandoffContextMessages(packet) };
}

/** In-place session model-switch helper keeping `AgentSession.setModel` within its LOC ratchet. */
export function applyParetoModelSwitch(
	agent: { state: { messages: AgentMessage[] } },
	previousModel: MorphModelRef | undefined,
	nextModel: MorphModelRef,
	cwd: string,
	env?: NodeJS.ProcessEnv,
): CrossProviderHandoffPacket | undefined {
	const handoff = applyCrossProviderHandoffOnModelSwitch({
		previousModel,
		nextModel,
		messages: agent.state.messages,
		cwd,
		env,
	});
	if (handoff) agent.state.messages = handoff.nextMessages;
	return handoff?.packet;
}
