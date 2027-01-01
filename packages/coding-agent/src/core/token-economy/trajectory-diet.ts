/**
 * Trajectory waste reducer adapted from AgentDiet (arXiv:2509.23586, FSE 2025).
 *
 * Targets three deterministic waste classes on outbound requests only (never mutating history):
 *   1. Useless waste: ANSI/VT escapes, `\r` progress overwrites, and runs of >=4 similar log lines.
 *   2. Redundant waste: earlier `grep`/`find`/`ls` outputs with no intervening mutating/bash call.
 *   3. Expired waste: earlier failing `bash` outputs ONLY when a later passing `bash` call with
 *      the exact same normalized segment key confirms resolution (unresolved errors stay verbatim).
 */

import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { compactUselessLogNoise, extractBashCommandKey } from "./diet-helpers.ts";

export { compactUselessLogNoise };

const REDUNDANT_ELIGIBLE_TOOLS = new Set(["grep", "find", "ls"]);
const MUTATING_TOOLS = new Set(["edit", "write", "bash"]);

interface CallInfo {
	readonly toolName: string;
	readonly signature: string;
	readonly bashKey: string | null;
}

export interface TrajectoryDietResult {
	readonly messages: AgentMessage[];
	readonly ansiLinesFolded: number;
	readonly redundantElided: number;
	readonly resolvedErrorsCondensed: number;
}

function stableArgsJson(args: unknown): string {
	if (!args || typeof args !== "object") return "{}";
	const keys = Object.keys(args as Record<string, unknown>).sort();
	const out: Record<string, unknown> = {};
	for (const k of keys) out[k] = (args as Record<string, unknown>)[k];
	try {
		return JSON.stringify(out);
	} catch {
		return "{}";
	}
}

function collectCallInfo(messages: readonly AgentMessage[]): Map<string, CallInfo> {
	const map = new Map<string, CallInfo>();
	for (const msg of messages) {
		if (msg.role !== "assistant") continue;
		const content = (msg as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const item = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
			if (item.type !== "toolCall" || typeof item.id !== "string" || typeof item.name !== "string") continue;
			let bashKey: string | null = null;
			if (item.name === "bash" && item.arguments && typeof item.arguments === "object") {
				const cmd = String((item.arguments as Record<string, unknown>).command ?? "");
				bashKey = cmd ? extractBashCommandKey(cmd) : null;
			}
			map.set(item.id, {
				toolName: item.name,
				signature: `${item.name}:${stableArgsJson(item.arguments)}`,
				bashKey,
			});
		}
	}
	return map;
}

function replaceTextContent(message: ToolResultMessage, replacement: string): ToolResultMessage {
	const nonText = message.content.filter((b) => b.type !== "text");
	return { ...message, content: [{ type: "text", text: replacement }, ...nonText] };
}

function joinText(message: ToolResultMessage): string {
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function condenseResolvedFailure(message: ToolResultMessage, bashKey: string): ToolResultMessage {
	const text = joinText(message);
	const lines = text.split("\n");
	const bytes = Buffer.byteLength(text, "utf8");
	const marker = `[resolved earlier failure for '${bashKey}': ${lines.length} lines, ${bytes} bytes condensed after later passing run]`;
	if (bytes <= Buffer.byteLength(marker, "utf8")) return message;
	return replaceTextContent(message, marker);
}

/** Cache-stable AgentDiet reducer keeping weak-map memos per original message. */
export class TrajectoryDietReducer {
	private readonly cleanedCache = new WeakMap<
		ToolResultMessage,
		{ readonly message: ToolResultMessage; readonly foldedLines: number }
	>();
	private readonly redundantCache = new WeakMap<ToolResultMessage, ToolResultMessage>();
	private readonly resolvedCache = new WeakMap<ToolResultMessage, ToolResultMessage>();

	reduce(
		messages: AgentMessage[],
		options: {
			readonly keepRecent?: number;
			readonly protectedToolCallIds?: ReadonlySet<string>;
		} = {},
	): TrajectoryDietResult {
		const keepRecent = Math.max(1, options.keepRecent ?? 3);
		const toolIndices: number[] = [];
		for (let i = 0; i < messages.length; i++) {
			if (messages[i].role === "toolResult") toolIndices.push(i);
		}
		if (toolIndices.length === 0) {
			return { messages, ansiLinesFolded: 0, redundantElided: 0, resolvedErrorsCondensed: 0 };
		}

		const calls = collectCallInfo(messages);
		const protectedTail = new Set(toolIndices.slice(Math.max(0, toolIndices.length - keepRecent)));

		const laterPassingBashKeys = new Set<string>();
		const laterSuccessSignatures = new Set<string>();
		const redundantIndices = new Set<number>();
		const resolvedFailureKeys = new Map<number, string>();

		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role !== "toolResult") continue;
			const toolMsg = msg as ToolResultMessage;
			const call = calls.get(toolMsg.toolCallId);
			if (!call) continue;

			if (!protectedTail.has(i) && !options.protectedToolCallIds?.has(toolMsg.toolCallId)) {
				if (
					toolMsg.isError &&
					toolMsg.toolName === "bash" &&
					call.bashKey &&
					laterPassingBashKeys.has(call.bashKey)
				) {
					resolvedFailureKeys.set(i, call.bashKey);
				} else if (
					!toolMsg.isError &&
					REDUNDANT_ELIGIBLE_TOOLS.has(toolMsg.toolName) &&
					laterSuccessSignatures.has(call.signature)
				) {
					redundantIndices.add(i);
				}
			}

			if (!toolMsg.isError) {
				if (toolMsg.toolName === "bash" && call.bashKey) laterPassingBashKeys.add(call.bashKey);
				if (REDUNDANT_ELIGIBLE_TOOLS.has(toolMsg.toolName)) laterSuccessSignatures.add(call.signature);
			}
			// Backward scan: any mutation or bash call invalidates earlier read-only evidence before it.
			if (MUTATING_TOOLS.has(toolMsg.toolName)) laterSuccessSignatures.clear();
		}

		let changed = false;
		let ansiLinesFolded = 0;
		let redundantElided = 0;
		let resolvedErrorsCondensed = 0;

		const out = messages.map((msg, index) => {
			if (msg.role !== "toolResult") return msg;
			const toolMsg = msg as ToolResultMessage;
			if (options.protectedToolCallIds?.has(toolMsg.toolCallId)) return msg;

			const resolvedKey = resolvedFailureKeys.get(index);
			if (resolvedKey) {
				let cached = this.resolvedCache.get(toolMsg);
				if (!cached) {
					cached = condenseResolvedFailure(toolMsg, resolvedKey);
					this.resolvedCache.set(toolMsg, cached);
				}
				if (cached !== toolMsg) {
					changed = true;
					resolvedErrorsCondensed += 1;
					return cached;
				}
			}

			if (redundantIndices.has(index)) {
				let cached = this.redundantCache.get(toolMsg);
				if (!cached) {
					const raw = joinText(toolMsg);
					const marker = `[redundant ${toolMsg.toolName} output omitted: ${Buffer.byteLength(raw, "utf8")} bytes; see newer identical call]`;
					cached =
						Buffer.byteLength(raw, "utf8") > Buffer.byteLength(marker, "utf8")
							? replaceTextContent(toolMsg, marker)
							: toolMsg;
					this.redundantCache.set(toolMsg, cached);
				}
				if (cached !== toolMsg) {
					changed = true;
					redundantElided += 1;
					return cached;
				}
			}

			if (!protectedTail.has(index) && !toolMsg.isError) {
				let cached = this.cleanedCache.get(toolMsg);
				if (!cached) {
					const raw = joinText(toolMsg);
					const compacted = compactUselessLogNoise(raw);
					cached =
						compacted.text !== raw
							? { message: replaceTextContent(toolMsg, compacted.text), foldedLines: compacted.foldedLines }
							: { message: toolMsg, foldedLines: 0 };
					this.cleanedCache.set(toolMsg, cached);
				}
				if (cached.message !== toolMsg) {
					changed = true;
					ansiLinesFolded += cached.foldedLines;
					return cached.message;
				}
			}

			return msg;
		});

		return { messages: changed ? out : messages, ansiLinesFolded, redundantElided, resolvedErrorsCondensed };
	}
}
