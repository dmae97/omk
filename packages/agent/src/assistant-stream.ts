/** Reads one provider reply into the loop transcript and publishes its lifecycle. */
import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream } from "omk-ai";
import { endMessage } from "./message-commit.ts";
import { createToolCallIds, type ToolCallIds } from "./tool-call-ids.ts";
import type { AgentContext, AgentEventSink } from "./types.ts";

/** Commit the final assistant message to the transcript and emit its lifecycle. */
async function commitFinalAssistantMessage(
	response: AssistantMessageEventStream,
	context: AgentContext,
	addedPartial: boolean,
	ids: ToolCallIds,
	emit: AgentEventSink,
): Promise<AssistantMessage> {
	const finalMessage = ids.finish(await response.result());
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: { ...finalMessage } });
	}
	const kept = await endMessage(finalMessage, emit);
	context.messages[context.messages.length - 1] = kept;
	return kept;
}

/** Forward a partial assistant update into the transcript and event sink. */
async function forwardPartialUpdate(
	event: Extract<AssistantMessageEvent, { partial: AssistantMessage }>,
	partialMessage: AssistantMessage | null,
	context: AgentContext,
	emit: AgentEventSink,
): Promise<AssistantMessage | null> {
	if (!partialMessage) {
		return partialMessage;
	}
	const updated = event.partial;
	context.messages[context.messages.length - 1] = updated;
	await emit({
		type: "message_update",
		assistantMessageEvent: event,
		message: { ...updated },
	});
	return updated;
}

/** Consume the assistant event stream, maintaining the partial message in the transcript. */
export async function consumeAssistantStream(
	response: AssistantMessageEventStream,
	context: AgentContext,
	emit: AgentEventSink,
): Promise<AssistantMessage> {
	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;
	// Built before the reply joins the transcript, so it holds only the earlier calls.
	const ids = createToolCallIds(context.messages);

	for await (const event of response) {
		switch (event.type) {
			case "start":
				partialMessage = ids.update(event).partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
				break;
			case "done":
			case "error":
				return commitFinalAssistantMessage(response, context, addedPartial, ids, emit);
			default:
				partialMessage = await forwardPartialUpdate(ids.update(event), partialMessage, context, emit);
		}
	}

	return commitFinalAssistantMessage(response, context, addedPartial, ids, emit);
}
