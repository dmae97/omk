export interface ToolContentBlock {
	readonly type: string;
	readonly id?: string;
}

export interface ToolPairMessage {
	readonly role: string;
	readonly content?: readonly ToolContentBlock[] | string;
	readonly toolCallId?: string;
}

function asBlocks(content: ToolPairMessage["content"]): readonly ToolContentBlock[] {
	return Array.isArray(content) ? content : [];
}

// Ordered call/result groups need no repair. Leave every other shape to the general matcher.
export function hasOrderedToolPairs(messages: readonly ToolPairMessage[]): boolean {
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "toolResult") return false;
		if (message.role !== "assistant") continue;
		const blocks = asBlocks(message.content);
		if (blocks.length === 0) return false;
		const groupIds = new Set<string>();
		for (const block of blocks) {
			if (block.type !== "toolCall") continue;
			if (typeof block.id !== "string" || groupIds.has(block.id)) return false;
			groupIds.add(block.id);
			const result = messages[++index];
			if (result?.role !== "toolResult" || result.toolCallId !== block.id) return false;
		}
	}
	return true;
}

export function applyToolPairRepair<T extends ToolPairMessage>(messages: readonly T[]): T[] {
	const repaired: T[] = [];
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index];
		if (message.role === "toolResult") continue;
		if (message.role !== "assistant") {
			repaired.push(message);
			continue;
		}
		const original = asBlocks(message.content);
		const hasCalls = original.some((block) => block.type === "toolCall");
		if (!hasCalls) {
			if (original.length > 0) repaired.push(message);
			continue;
		}
		let runEnd = index + 1;
		const adjacentResults = new Map<string, T>();
		while (runEnd < messages.length && messages[runEnd]?.role === "toolResult") {
			const res = messages[runEnd];
			if (typeof res.toolCallId === "string" && !adjacentResults.has(res.toolCallId)) {
				adjacentResults.set(res.toolCallId, res);
			}
			runEnd += 1;
		}
		const keptCallIds = new Set<string>();
		const content = original.filter((block) => {
			if (block.type !== "toolCall") return true;
			if (typeof block.id !== "string" || keptCallIds.has(block.id) || !adjacentResults.has(block.id)) return false;
			keptCallIds.add(block.id);
			return true;
		});
		if (content.length > 0) {
			repaired.push(content.length === original.length ? message : { ...message, content });
			for (let j = index + 1; j < runEnd; j++) {
				const res = messages[j];
				if (typeof res.toolCallId === "string" && keptCallIds.has(res.toolCallId)) {
					repaired.push(res);
					keptCallIds.delete(res.toolCallId);
				}
			}
		}
		index = runEnd - 1;
	}
	return repaired;
}
