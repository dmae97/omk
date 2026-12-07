/**
 * Surrogate-safe Unicode code-point counting and head/tail slicing for outbound tool-result pruning.
 * Avoids O(N^2) string concatenation while never splitting UTF-16 surrogate pairs.
 */
import type { ToolResultMessage } from "omk-ai";

export interface CodePointPruneConfig {
	readonly minCodePoints: number;
	readonly headCodePoints: number;
	readonly tailCodePoints: number;
	readonly marker: string;
}

/** Count Unicode code points in `text` without allocating an intermediate array. */
export function countCodePoints(text: string): number {
	let count = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) i += 1;
		}
		count += 1;
	}
	return count;
}

/** Advance `cpTarget` Unicode code points from index 0 and return the UTF-16 offset. */
function utf16OffsetAfterCodePoints(text: string, cpTarget: number): number {
	if (cpTarget <= 0) return 0;
	let count = 0;
	let i = 0;
	while (i < text.length && count < cpTarget) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) i += 1;
		}
		i += 1;
		count += 1;
	}
	return i;
}

/**
 * Prune a `ToolResultMessage`'s combined text blocks to `headCodePoints` + `marker` + `tailCodePoints`
 * when total code points exceed `minCodePoints`. Preserves non-text blocks, message metadata, and
 * surrogate-pair boundaries; returns the original message reference when no pruning is needed.
 */
export function pruneToolResultByCodePoints(
	message: ToolResultMessage,
	config: CodePointPruneConfig,
): { readonly message: ToolResultMessage; readonly savedCodePoints: number } {
	const blockCounts: number[] = [];
	let total = 0;
	for (const block of message.content) {
		if (block.type === "text") {
			const count = countCodePoints(block.text);
			blockCounts.push(count);
			total += count;
		} else {
			blockCounts.push(0);
		}
	}
	if (total <= config.minCodePoints) {
		return { message, savedCodePoints: 0 };
	}

	const tailStart = Math.max(config.headCodePoints, total - config.tailCodePoints);
	let offset = 0;
	let marked = false;
	const content = message.content.map((block, index) => {
		if (block.type !== "text") return block;
		const len = blockCounts[index];
		const blockStart = offset;
		const blockEnd = offset + len;
		offset = blockEnd;

		if (blockEnd <= config.headCodePoints || blockStart >= tailStart) {
			return block;
		}

		let text = "";
		if (blockStart < config.headCodePoints) {
			const headEndIdx = utf16OffsetAfterCodePoints(block.text, config.headCodePoints - blockStart);
			text += block.text.slice(0, headEndIdx);
		}
		if (!marked) {
			text += config.marker;
			marked = true;
		}
		if (blockEnd > tailStart) {
			const tailStartIdx = utf16OffsetAfterCodePoints(block.text, tailStart - blockStart);
			text += block.text.slice(tailStartIdx);
		}
		return { ...block, text };
	});

	const kept = config.headCodePoints + config.tailCodePoints + countCodePoints(config.marker);
	return { message: { ...message, content }, savedCodePoints: Math.max(0, total - kept) };
}
