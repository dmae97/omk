import type { CacheControlEphemeral, MessageParam } from "@anthropic-ai/sdk/resources/messages.js";

export const ANTHROPIC_MAX_CACHE_BREAKPOINTS = 4;
export const MAX_CONVERSATION_CACHE_BREAKPOINTS = 2;

export function countCacheControls(items: ReadonlyArray<{ cache_control?: unknown }> | undefined): number {
	if (!items) return 0;
	let count = 0;
	for (const item of items) {
		if (item.cache_control != null) count += 1;
	}
	return count;
}

export function countBedrockCachePoints(items: ReadonlyArray<{ cachePoint?: unknown }> | undefined): number {
	if (!items) return 0;
	let count = 0;
	for (const item of items) {
		if (item.cachePoint != null) count += 1;
	}
	return count;
}

export function remainingConversationBreakpoints(usedBreakpoints: number): number {
	return Math.max(0, Math.min(MAX_CONVERSATION_CACHE_BREAKPOINTS, ANTHROPIC_MAX_CACHE_BREAKPOINTS - usedBreakpoints));
}

function tryMarkAnthropicMessage(message: MessageParam, cacheControl: CacheControlEphemeral): boolean {
	if (typeof message.content === "string") {
		if (message.content.length === 0) return false;
		message.content = [{ type: "text", text: message.content, cache_control: cacheControl }];
		return true;
	}

	if (!Array.isArray(message.content)) return false;

	for (let i = message.content.length - 1; i >= 0; i--) {
		const block = message.content[i];
		if (message.role === "user") {
			if (block.type === "text") {
				if (block.text.length === 0) continue;
				block.cache_control = cacheControl;
				return true;
			}
			if (block.type === "image" || block.type === "tool_result" || block.type === "document") {
				block.cache_control = cacheControl;
				return true;
			}
		} else {
			// Anthropic rejects cache_control on thinking and redacted_thinking blocks.
			if (block.type === "text") {
				if (block.text.length === 0) continue;
				block.cache_control = cacheControl;
				return true;
			}
			if (block.type === "tool_use") {
				block.cache_control = cacheControl;
				return true;
			}
		}
	}

	return false;
}

/**
 * Place rolling conversation cache breakpoints on Anthropic message params
 * without exceeding the caller's remaining budget (at most 2 message markers).
 *
 * When the final message is `user`, marks the latest and penultimate cacheable
 * `user` messages so the penultimate checkpoint stays warm on the next turn.
 * When the final message is `assistant`, marks its last non-thinking block and
 * the preceding cacheable `user` message.
 */
export function applyAnthropicMessageBreakpoints(
	params: MessageParam[],
	cacheControl: CacheControlEphemeral,
	maxBreakpoints: number,
): number {
	const limit = Math.min(MAX_CONVERSATION_CACHE_BREAKPOINTS, maxBreakpoints);
	if (limit <= 0 || params.length === 0) return 0;

	let placed = 0;
	const lastIndex = params.length - 1;
	const lastMessage = params[lastIndex];

	if (lastMessage.role === "assistant") {
		if (tryMarkAnthropicMessage(lastMessage, cacheControl)) {
			placed += 1;
		}
		for (let i = lastIndex - 1; i >= 0 && placed < limit; i--) {
			if (params[i].role === "user" && tryMarkAnthropicMessage(params[i], cacheControl)) {
				placed += 1;
			}
		}
		return placed;
	}

	for (let i = lastIndex; i >= 0 && placed < limit; i--) {
		if (params[i].role === "user" && tryMarkAnthropicMessage(params[i], cacheControl)) {
			placed += 1;
		}
	}
	return placed;
}

/**
 * Place rolling conversation breakpoints on OpenAI-compatible Anthropic payloads
 * (e.g., OpenRouter Claude). Prefers rolling `user` turns so each turn reuses
 * the previous user breakpoint, falling back to `assistant` when the final
 * conversation message is an assistant message or no user message is cacheable.
 */
export function applyOpenAICompatMessageBreakpoints<TMessage extends { role: string }>(
	messages: readonly TMessage[],
	markMessage: (message: TMessage) => boolean,
	maxBreakpoints: number,
): number {
	const limit = Math.min(MAX_CONVERSATION_CACHE_BREAKPOINTS, maxBreakpoints);
	if (limit <= 0 || messages.length === 0) return 0;

	let lastConversationIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const role = messages[i].role;
		if (role === "user" || role === "assistant") {
			lastConversationIndex = i;
			break;
		}
	}
	if (lastConversationIndex === -1) return 0;

	let placed = 0;
	const lastMessage = messages[lastConversationIndex];
	if (lastMessage.role === "assistant") {
		if (markMessage(lastMessage)) placed += 1;
		for (let i = lastConversationIndex - 1; i >= 0 && placed < limit; i--) {
			if (messages[i].role === "user" && markMessage(messages[i])) placed += 1;
		}
		return placed;
	}

	for (let i = lastConversationIndex; i >= 0 && placed < limit; i--) {
		if (messages[i].role === "user" && markMessage(messages[i])) placed += 1;
	}
	if (placed === 0) {
		for (let i = lastConversationIndex; i >= 0 && placed < limit; i--) {
			if (messages[i].role === "assistant" && markMessage(messages[i])) placed += 1;
		}
	}
	return placed;
}

/**
 * Place rolling dual Bedrock Converse `cachePoint` blocks on the latest and
 * penultimate user messages within the remaining 4-checkpoint ceiling.
 */
export function applyBedrockMessageCachePoints<
	TBlock,
	TCachePoint extends TBlock,
	TMessage extends { role?: string; content?: TBlock[] },
>(messages: readonly TMessage[], userRole: string, cachePointBlock: TCachePoint, maxBreakpoints: number): number {
	const limit = Math.min(MAX_CONVERSATION_CACHE_BREAKPOINTS, maxBreakpoints);
	if (limit <= 0 || messages.length === 0) return 0;

	let placed = 0;
	for (let i = messages.length - 1; i >= 0 && placed < limit; i--) {
		const message = messages[i];
		if (message.role === userRole && Array.isArray(message.content) && message.content.length > 0) {
			message.content.push(cachePointBlock);
			placed += 1;
		}
	}
	return placed;
}

export function applyBedrockConverseCaching<
	TBlock,
	TCachePoint extends TBlock,
	TMessage extends { role?: string; content?: TBlock[] },
>(
	system: ReadonlyArray<{ cachePoint?: unknown }> | undefined,
	tools: ReadonlyArray<{ cachePoint?: unknown }> | undefined,
	messages: readonly TMessage[],
	userRole: string,
	cachePointBlock: TCachePoint | undefined,
): number {
	if (cachePointBlock === undefined) return 0;
	const used = countBedrockCachePoints(system) + countBedrockCachePoints(tools);
	return applyBedrockMessageCachePoints(messages, userRole, cachePointBlock, remainingConversationBreakpoints(used));
}
