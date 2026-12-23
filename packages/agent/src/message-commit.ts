/**
 * Publishes finished messages and keeps the version subscribers settle on: what a `message_end`
 * listener replaced is what the run executes, sends and returns.
 */
import type { AgentContext, AgentEventSink, AgentMessage } from "./types.ts";

function replaces<T extends AgentMessage>(candidate: unknown, message: T): candidate is T {
	return typeof candidate === "object" && candidate !== null && (candidate as AgentMessage).role === message.role;
}

/** Publish `message_end` and return the message subscribers keep. */
export async function endMessage<T extends AgentMessage>(message: T, emit: AgentEventSink): Promise<T> {
	const kept = await emit({ type: "message_end", message });
	return replaces(kept, message) ? kept : message;
}

/** Publish a new message and add the version subscribers keep to the transcript. */
export async function commitMessage<T extends AgentMessage>(
	message: T,
	context: AgentContext,
	emit: AgentEventSink,
): Promise<T> {
	await emit({ type: "message_start", message });
	const kept = await endMessage(message, emit);
	context.messages.push(kept);
	return kept;
}
