import { createHash } from "node:crypto";
import type { AgentMessage, StreamFn } from "omk-agent-core";
import type { Api, Model } from "omk-ai";
import { recoverBeforeOutput } from "./recover-before-output.ts";

/** The only stable part of the provider's message; the rest names the change and varies. */
const STALE_THINKING = "bound to a different conversation";

/** APIs that carry thinking back with the signature that binds it to its conversation. */
const SIGNED_THINKING_APIS: ReadonlySet<Api> = new Set<Api>(["anthropic-messages", "bedrock-converse-stream"]);

type WireRecord = Readonly<Record<string, unknown>>;

interface SignedThinking {
	readonly message: number;
	readonly block: number;
	readonly key: string;
}

/**
 * Claude 5.5 and later bind each thinking block to everything that came before it and refuse the whole
 * request once that changed. OMK changes it on purpose: compaction, tool-set changes, extension prompts,
 * folded results. Without an answer the session is stuck, because its history keeps the refused block.
 *
 * This is the documented manual recovery: send the request again without the block the provider named and
 * the thinking after it, and keep those blocks out from then on. Thinking from before the change stays.
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation
 */
export function createStaleThinkingRecoveryStreamFn(inner: StreamFn): StreamFn {
	const refused = new Set<string>();
	return async (model, context, options) => {
		if (!SIGNED_THINKING_APIS.has(model.api) || !carriesSignedThinking(context.messages)) {
			return inner(model, context, options);
		}
		let sent: unknown;
		const issue = async () =>
			inner(model, context, {
				...options,
				onPayload: async (payload, payloadModel) => {
					sent = withoutRefused((await options?.onPayload?.(payload, payloadModel)) ?? payload, refused);
					return sent;
				},
			});
		let narrowed = false;
		return recoverBeforeOutput(
			model,
			await issue(),
			async (rejected) => {
				const message = rejected.errorMessage;
				if (!message?.includes(STALE_THINKING)) return undefined;
				const thinking = signedThinking(sent);
				const stale = narrowed ? thinking : staleFrom(thinking, message);
				if (stale.length === 0) return undefined;
				narrowed = true;
				for (const block of stale) refused.add(block.key);
				return {
					reissued: await issue(),
					diagnostic: {
						type: "stale_thinking_dropped",
						timestamp: Date.now(),
						error: { message },
						details: { blocks: stale.length },
					},
				};
			},
			options?.signal,
		);
	};
}

/** Fable and Mythos have bound thinking to what came before it since 5.1; Opus, Sonnet and Haiku since 5.5. */
export function bindsThinkingToPrefix(model: Partial<Pick<Model<Api>, "api" | "id">> | undefined): boolean {
	if (model?.api === undefined || !SIGNED_THINKING_APIS.has(model.api)) return false;
	const named = /claude-(fable|mythos|opus|sonnet|haiku)-(\d+)(?:[.-](\d{1,2})(?!\d))?/.exec(model.id ?? "");
	if (named === null) return false;
	const [, family, major, minor = "0"] = named;
	const since = family === "fable" || family === "mythos" ? 501 : 505;
	return Number(major) * 100 + Number(minor) >= since;
}

export function carriesSignedThinking(messages: readonly AgentMessage[]): boolean {
	return messages.some(
		(message) =>
			message.role === "assistant" &&
			message.content.some((block) => block.type === "thinking" && Boolean(block.thinkingSignature)),
	);
}

/**
 * The provider names the first stale block, and thinking after a gap is stale too. It counts neighbouring
 * messages of one role as a single message, so the named position is never later than the real one.
 */
function staleFrom(thinking: readonly SignedThinking[], message: string): readonly SignedThinking[] {
	const named = /messages\.(\d+)\.content\.(\d+)/.exec(message);
	if (named === null) return thinking;
	const at = { message: Number(named[1]), block: Number(named[2]) };
	const stale = thinking.filter(
		(block) => block.message > at.message || (block.message === at.message && block.block >= at.block),
	);
	return stale.length > 0 ? stale : thinking;
}

function signedThinking(payload: unknown): SignedThinking[] {
	return wireMessages(payload).flatMap((message, messageIndex) =>
		wireContent(message).flatMap((block, blockIndex) => {
			const key = signedThinkingKey(block);
			return key === undefined ? [] : [{ message: messageIndex, block: blockIndex, key }];
		}),
	);
}

function withoutRefused(payload: unknown, refused: ReadonlySet<string>): unknown {
	if (refused.size === 0 || !isRecord(payload)) return payload;
	const messages = wireMessages(payload).flatMap((message) => {
		const content = wireContent(message);
		const kept = content.filter((block) => {
			const key = signedThinkingKey(block);
			return key === undefined || !refused.has(key);
		});
		if (kept.length === content.length) return [message];
		// The API refuses an assistant message without content.
		return kept.length === 0 ? [] : [{ ...(message as WireRecord), content: kept }];
	});
	return { ...payload, messages };
}

/** Messages API: `thinking.signature` or `redacted_thinking.data`. Bedrock Converse: `reasoningContent`. */
function signatureOf(block: WireRecord): unknown {
	if (block.type === "thinking") return block.signature;
	if (block.type === "redacted_thinking") return block.data;
	const reasoning = isRecord(block.reasoningContent) ? block.reasoningContent.reasoningText : undefined;
	return isRecord(reasoning) ? reasoning.signature : undefined;
}

/** A digest, so that remembering a block does not keep its whole encrypted reasoning alive. */
function signedThinkingKey(block: unknown): string | undefined {
	const signature = isRecord(block) ? signatureOf(block) : undefined;
	return typeof signature === "string" && signature !== ""
		? createHash("sha256").update(signature).digest("base64")
		: undefined;
}

function wireMessages(payload: unknown): readonly unknown[] {
	return isRecord(payload) && Array.isArray(payload.messages) ? payload.messages : [];
}

function wireContent(message: unknown): readonly unknown[] {
	return isRecord(message) && message.role === "assistant" && Array.isArray(message.content) ? message.content : [];
}

function isRecord(value: unknown): value is WireRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
