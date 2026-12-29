/** Which tool results outbound compaction must leave verbatim. */

import type { AgentMessage } from "omk-agent-core";

export interface SessionBranchReader {
	getBranch(): readonly {
		readonly type: string;
		readonly id: string;
		readonly firstKeptEntryId?: string;
		readonly message?: { readonly role?: string; readonly toolCallId?: string };
	}[];
	getSessionId(): string;
}

/** Collect toolCallIds inside the latest compaction's kept tail so C1 never masks them. */
export function collectKeptTailToolCallIds(
	branch: ReturnType<SessionBranchReader["getBranch"]>,
): ReadonlySet<string> | undefined {
	let compactionIdx = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") {
			compactionIdx = i;
			break;
		}
	}
	if (compactionIdx < 0) return undefined;
	const firstKeptId = branch[compactionIdx].firstKeptEntryId;
	if (!firstKeptId) return undefined;
	const ids = new Set<string>();
	let inKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = branch[i];
		if (entry.id === firstKeptId) inKept = true;
		if (inKept && entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolCallId) {
			ids.add(entry.message.toolCallId);
		}
	}
	return ids.size > 0 ? ids : undefined;
}

/**
 * Adds the results the model has not answered yet to the kept tail. A failed or aborted reply is not an answer.
 * Without an assistant message there is no proof that a result is new, so only the kept tail stays protected.
 */
export function withUnseenToolCallIds(
	messages: readonly AgentMessage[],
	keptTail: ReadonlySet<string> | undefined,
): ReadonlySet<string> | undefined {
	const ids = new Set(keptTail);
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "toolResult") ids.add(message.toolCallId);
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted")
			return ids;
	}
	return keptTail;
}
