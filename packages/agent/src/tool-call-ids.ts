/**
 * Gives each tool call of a reply an id the transcript does not hold yet. Some servers number calls per
 * reply or omit ids, and a repeated or empty id makes the transcript, and so the session, unusable.
 */
import type { AssistantMessage, AssistantMessageEvent } from "omk-ai";
import type { AgentMessage } from "./types.ts";

type PartialEvent = Extract<AssistantMessageEvent, { partial: AssistantMessage }>;

export interface ToolCallIds {
	/** A streamed update with the reply's ids applied. */
	update(event: PartialEvent): PartialEvent;
	/** The finished reply. One that repeats an id of its own becomes an error without its calls. */
	finish(message: AssistantMessage): AssistantMessage;
}

const REPEATED_ID_ERROR =
	"Refusing tool execution: the reply used the same tool call id twice, so its results could not be told apart.";

export function createToolCallIds(history: readonly AgentMessage[]): ToolCallIds {
	const used = new Set<string>();
	for (const message of history) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) if (block.type === "toolCall") used.add(block.id);
	}
	// Keyed by content index, so every update of the reply reports the same id.
	const assigned = new Map<number, string>();

	const rename = (message: AssistantMessage): AssistantMessage => {
		let content: AssistantMessage["content"] | undefined;
		for (const [index, block] of message.content.entries()) {
			if (block.type !== "toolCall") continue;
			let id = assigned.get(index);
			if (id === undefined && (block.id === "" || used.has(block.id))) {
				id = `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
				assigned.set(index, id);
			}
			if (id === undefined) continue;
			content ??= message.content.slice();
			content[index] = { ...block, id };
		}
		return content ? { ...message, content } : message;
	};

	return {
		update(event) {
			const partial = rename(event.partial);
			if (partial === event.partial) return event;
			if (event.type !== "toolcall_end") return { ...event, partial };
			const block = partial.content[event.contentIndex];
			const id = block?.type === "toolCall" ? block.id : event.toolCall.id;
			return { ...event, partial, toolCall: { ...event.toolCall, id } };
		},
		finish(message) {
			const own = message.content.flatMap((block) => (block.type === "toolCall" && block.id ? [block.id] : []));
			if (new Set(own).size === own.length) return rename(message);
			return {
				...message,
				content: message.content.filter((block) => block.type !== "toolCall"),
				stopReason: message.stopReason === "aborted" ? "aborted" : "error",
				errorMessage: message.errorMessage ?? REPEATED_ID_ERROR,
			};
		},
	};
}
