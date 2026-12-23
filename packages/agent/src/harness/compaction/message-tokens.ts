import type { AssistantMessage } from "omk-ai";
import type { AgentMessage } from "../../types.ts";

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
		return content.length;
	}

	let chars = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) {
			chars += block.text.length;
		} else if (block.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		}
	}
	return chars;
}

/** Estimate token count for one message using a conservative character heuristic. */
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
					chars += block.text.length;
				} else if (block.type === "thinking") {
					chars += block.thinking.length;
				} else if (block.type === "toolCall") {
					chars += block.name.length + safeJsonStringify(block.arguments).length;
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
			return ESTIMATED_MESSAGE_OVERHEAD_TOKENS + Math.ceil((message.command.length + message.output.length) / 4);
		case "branchSummary":
		case "compactionSummary":
			return ESTIMATED_MESSAGE_OVERHEAD_TOKENS + Math.ceil(message.summary.length / 4);
		default:
			// Keep unknown runtime extensions conservative: compaction may trigger
			// earlier, never after the previous estimate would have triggered it.
			return ESTIMATED_UNKNOWN_MESSAGE_TOKENS;
	}
}
