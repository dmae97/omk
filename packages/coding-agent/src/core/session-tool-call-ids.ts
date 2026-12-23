/**
 * Saved sessions from servers that number calls per reply or omit ids can hold one id twice in a context
 * window, or an empty one, and such a session does not load. Projecting a branch renames those calls and
 * their results, closes the ones that never ran, and gives the same ids on every load.
 */
import { type AgentMessage, createSyntheticToolResult } from "omk-agent-core";

interface BranchEntry {
	type: string;
	id: string;
	parentId: string | null;
	message?: unknown;
	firstKeptEntryId?: string;
}

const CONTEXT_ENTRY_TYPES = new Set(["message", "custom_message", "branch_summary"]);

export function renameRepeatedToolCallIds<T extends BranchEntry>(path: T[]): T[] {
	const positions = new Map(path.map((entry, index) => [entry.id, index]));
	const lastUsed = new Map<string, number>();
	/** Calls of a renamed reply still waiting for their results, by the id the file holds. */
	const open = new Map<string, Array<{ id: string; name: string }>>();
	let reply: { entry: T; timestamp: number } | undefined;
	let windowStart = 0;
	let changed = false;
	const projected: T[] = [];

	const closeOpenCalls = () => {
		for (const call of [...open.values()].flat()) {
			if (!reply) break;
			const message = createSyntheticToolResult(
				call.id,
				call.name,
				"Tool result missing: the run that made this call stopped before running it",
				reply.timestamp,
				"skipped",
			);
			projected.push({ ...reply.entry, id: `${reply.entry.id}-${call.id}`, parentId: reply.entry.id, message });
			changed = true;
		}
		open.clear();
	};

	for (const [index, entry] of path.entries()) {
		if (entry.type === "compaction") windowStart = positions.get(entry.firstKeptEntryId ?? "") ?? index;
		const message = entry.type === "message" ? (entry.message as AgentMessage) : undefined;
		if (message?.role === "toolResult") {
			const call = open.get(message.toolCallId)?.shift();
			if (!call || call.id === message.toolCallId) projected.push(entry);
			else projected.push({ ...entry, message: { ...message, toolCallId: call.id } });
			continue;
		}
		if (CONTEXT_ENTRY_TYPES.has(entry.type)) closeOpenCalls();
		if (message?.role !== "assistant") {
			projected.push(entry);
			continue;
		}
		let renamed = false;
		const calls: Array<{ from: string; id: string; name: string }> = [];
		const content = message.content.map((block, position) => {
			if (block.type !== "toolCall") return block;
			const repeated = block.id === "" || (lastUsed.get(block.id) ?? -1) >= windowStart;
			// The part after "|" is the OpenAI Responses item id, which a new call id cannot carry.
			const id = repeated ? `${block.id.split("|")[0] || "call"}_${entry.id}_${position}` : block.id;
			renamed ||= repeated;
			lastUsed.set(id, index);
			calls.push({ from: block.id, id, name: block.name });
			return repeated ? { ...block, id } : block;
		});
		if (renamed) {
			changed = true;
			reply = { entry, timestamp: message.timestamp };
			for (const call of calls) open.set(call.from, [...(open.get(call.from) ?? []), call]);
		}
		projected.push(renamed ? { ...entry, message: { ...message, content } } : entry);
	}
	closeOpenCalls();
	return changed ? projected : path;
}
