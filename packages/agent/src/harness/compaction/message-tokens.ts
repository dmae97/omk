import type { AssistantMessage } from "omk-ai";
import type { AgentMessage } from "../../types.ts";
import { tokenEstimateLength } from "../utils/token-estimate.ts";

const ESTIMATED_IMAGE_CHARS = 4800;
const ESTIMATED_MESSAGE_OVERHEAD_TOKENS = 4;
const ESTIMATED_UNKNOWN_MESSAGE_TOKENS = 4;

function safeJsonStringify(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "undefined";
	} catch {
		return "[unserializable]";
	}
}

function estimateTextAndImageContentChars(content: string | Array<{ type: string; text?: string }>): number {
	if (typeof content === "string") {
		return tokenEstimateLength(content);
	}

	let chars = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) {
			chars += tokenEstimateLength(block.text);
		} else if (block.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		}
	}
	return chars;
}

/** Estimate token count for one message: chars/4, with Hangul, kana and CJK ideographs as one token each. */
export function estimateTokens(message: AgentMessage): number {
	switch (message.role) {
		case "user":
			return (
				ESTIMATED_MESSAGE_OVERHEAD_TOKENS +
				Math.ceil(
					estimateTextAndImageContentChars(
						(message as { content: string | Array<{ type: string; text?: string }> }).content,
					) / 4,
				)
			);
		case "assistant": {
			const assistant = message as AssistantMessage;
			let chars = 0;
			for (const block of assistant.content) {
				if (block.type === "text") {
					chars += tokenEstimateLength(block.text);
				} else if (block.type === "thinking") {
					chars += tokenEstimateLength(block.thinking);
				} else if (block.type === "toolCall") {
					chars += tokenEstimateLength(block.name) + tokenEstimateLength(safeJsonStringify(block.arguments));
				}
			}
			return ESTIMATED_MESSAGE_OVERHEAD_TOKENS + Math.ceil(chars / 4);
		}
		case "custom":
		case "toolResult":
			return ESTIMATED_MESSAGE_OVERHEAD_TOKENS + Math.ceil(estimateTextAndImageContentChars(message.content) / 4);
		case "bashExecution":
			// convertToLlm never sends excluded output.
			if (message.excludeFromContext) return 0;
			return (
				ESTIMATED_MESSAGE_OVERHEAD_TOKENS +
				Math.ceil((tokenEstimateLength(message.command) + tokenEstimateLength(message.output)) / 4)
			);
		case "branchSummary":
		case "compactionSummary":
			return ESTIMATED_MESSAGE_OVERHEAD_TOKENS + Math.ceil(tokenEstimateLength(message.summary) / 4);
		default:
			// Keep unknown runtime extensions conservative: compaction may trigger
			// earlier, never after the previous estimate would have triggered it.
			return ESTIMATED_UNKNOWN_MESSAGE_TOKENS;
	}
}
