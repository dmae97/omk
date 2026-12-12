import type { AssistantMessage, AssistantMessageEvent } from "omk-ai";

type ThinkingEndEvent = Extract<AssistantMessageEvent, { type: "thinking_end" }>;

export interface AttemptStreamBalance {
	/** Whether any attempt has forwarded a `start` event to the outer stream. */
	hasForwardedStart(): boolean;
	/** Record an event that was forwarded to the outer stream. */
	observe(event: AssistantMessageEvent): void;
	/** Return and clear a synthetic `thinking_end` if a thinking block is currently open. */
	closeOpenThinking(): ThinkingEndEvent | undefined;
}

/**
 * Tracks outer-stream framing across a capped first attempt and its retry so the
 * outer stream emits exactly one `start` and closes any open thinking block before
 * retry events arrive.
 */
export function createAttemptStreamBalance(): AttemptStreamBalance {
	let forwardedStart = false;
	let openThinking: { index: number; content: string; partial: AssistantMessage } | undefined;

	return {
		hasForwardedStart: () => forwardedStart,
		observe(event) {
			if (event.type === "start") {
				forwardedStart = true;
			} else if (event.type === "thinking_start") {
				const part = event.partial.content[event.contentIndex];
				openThinking = {
					index: event.contentIndex,
					content: part?.type === "thinking" ? part.thinking : "",
					partial: event.partial,
				};
			} else if (event.type === "thinking_delta" && openThinking?.index === event.contentIndex) {
				openThinking.content += event.delta;
				openThinking.partial = event.partial;
			} else if (event.type === "thinking_end" && openThinking?.index === event.contentIndex) {
				openThinking = undefined;
			}
		},
		closeOpenThinking() {
			if (!openThinking) return undefined;
			const closing: ThinkingEndEvent = {
				type: "thinking_end",
				contentIndex: openThinking.index,
				content: openThinking.content,
				partial: openThinking.partial,
			};
			openThinking = undefined;
			return closing;
		},
	};
}
