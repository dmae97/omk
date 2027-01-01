/**
 * Episode folder adapted from Context-Folding (arXiv:2510.11967) and
 * ACON (arXiv:2510.00615, ICLR).
 *
 * Detects closed read-only exploration episodes (contiguous runs of >=3 non-error
 * `read`/`grep`/`find`/`ls` tool results followed by a later mutating/bash/user
 * turn and strictly older than the newest `keepRecent` results). Replaces verbose
 * payloads inside closed episodes with concise ACON-style capsules retaining the
 * file path or query, up to 4 structural anchors, line/byte counts, and an exact
 * re-read locator.
 */

import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";

const EXPLORE_TOOLS = new Set(["read", "grep", "find", "ls"]);
const CLOSING_TOOLS = new Set(["edit", "write", "bash"]);
const ANCHOR_RE = /^\s*(?:export\b|function\b|class\b|interface\b|type\b|fn\s+|pub\s+fn\b|def\s+|struct\s+)/;

export interface EpisodeFoldOptions {
	readonly minEpisodeLength?: number;
	readonly keepRecent?: number;
	readonly minBytesToFold?: number;
	readonly protectedToolCallIds?: ReadonlySet<string>;
}

export interface EpisodeFoldResult {
	readonly messages: AgentMessage[];
	readonly foldedEpisodes: number;
	readonly foldedResults: number;
	readonly savedBytes: number;
}

function collectCallTargets(messages: readonly AgentMessage[]): Map<string, string> {
	const targets = new Map<string, string>();
	for (const msg of messages) {
		if (msg.role !== "assistant") continue;
		const content = (msg as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
			const args =
				block.arguments && typeof block.arguments === "object" ? (block.arguments as Record<string, unknown>) : {};
			const label = args.path ?? args.pattern ?? args.file_path ?? args.query ?? block.name ?? "target";
			targets.set(block.id, String(label).slice(0, 80));
		}
	}
	return targets;
}

function joinText(message: ToolResultMessage): string {
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function extractAnchors(text: string): string[] {
	const anchors: string[] = [];
	for (const raw of text.split("\n")) {
		const trimmed = raw.trim();
		if (!trimmed || !ANCHOR_RE.test(raw)) continue;
		anchors.push(trimmed.slice(0, 72));
		if (anchors.length >= 4) break;
	}
	return anchors;
}

function buildCapsule(
	message: ToolResultMessage,
	target: string,
	episodeId: number,
): {
	readonly message: ToolResultMessage;
	readonly savedBytes: number;
} {
	const text = joinText(message);
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes === 0) return { message, savedBytes: 0 };
	const lineCount = text.split("\n").length;
	const anchors = extractAnchors(text);
	const anchorPart = anchors.length > 0 ? `; anchors: ${anchors.join(" | ")}` : "";
	const capsule = `[folded episode #${episodeId} ${message.toolName}(${target}): ${lineCount} lines, ${bytes} bytes${anchorPart}; re-read to expand]`;
	const capsuleBytes = Buffer.byteLength(capsule, "utf8");
	if (bytes <= capsuleBytes) return { message, savedBytes: 0 };
	const nonText = message.content.filter((b) => b.type !== "text");
	return {
		message: { ...message, content: [{ type: "text", text: capsule }, ...nonText] },
		savedBytes: bytes - capsuleBytes,
	};
}

/** Cache-stable Context-Folding / ACON episode reducer. */
export class EpisodeFolder {
	private nextEpisodeId = 1;
	private readonly episodeIds = new WeakMap<ToolResultMessage, number>();
	private readonly cache = new WeakMap<
		ToolResultMessage,
		{ readonly episodeId: number; readonly message: ToolResultMessage; readonly savedBytes: number }
	>();

	fold(messages: AgentMessage[], options: EpisodeFoldOptions = {}): EpisodeFoldResult {
		const minLen = Math.max(2, options.minEpisodeLength ?? 3);
		const keepRecent = Math.max(1, options.keepRecent ?? 5);
		const minBytes = Math.max(256, options.minBytesToFold ?? 600);

		const toolIndices: number[] = [];
		for (let i = 0; i < messages.length; i++) {
			if (messages[i].role === "toolResult") toolIndices.push(i);
		}
		const protectedTail = new Set(toolIndices.slice(Math.max(0, toolIndices.length - keepRecent)));

		const foldTargets = new Map<number, number>();
		let run: number[] = [];

		const closeRun = () => {
			if (run.length >= minLen) {
				const anchorMsg = messages[run[0]] as ToolResultMessage;
				let episodeId = this.episodeIds.get(anchorMsg);
				if (episodeId === undefined) {
					episodeId = this.nextEpisodeId++;
					this.episodeIds.set(anchorMsg, episodeId);
				}
				for (const idx of run) foldTargets.set(idx, episodeId);
			}
			run = [];
		};

		for (let i = 0; i < messages.length; i++) {
			const msg = messages[i];
			if (msg.role === "user") {
				closeRun();
				continue;
			}
			if (msg.role !== "toolResult") continue;
			const toolMsg = msg as ToolResultMessage;
			if (CLOSING_TOOLS.has(toolMsg.toolName)) {
				closeRun();
				continue;
			}
			if (
				EXPLORE_TOOLS.has(toolMsg.toolName) &&
				!toolMsg.isError &&
				!protectedTail.has(i) &&
				!options.protectedToolCallIds?.has(toolMsg.toolCallId)
			) {
				run.push(i);
			} else {
				closeRun();
			}
		}

		if (foldTargets.size === 0) {
			return { messages, foldedEpisodes: 0, foldedResults: 0, savedBytes: 0 };
		}

		const targets = collectCallTargets(messages);
		let changed = false;
		let foldedResults = 0;
		let savedBytes = 0;
		const touchedEpisodes = new Set<number>();

		const out = messages.map((msg, index) => {
			const episodeId = foldTargets.get(index);
			if (episodeId === undefined || msg.role !== "toolResult") return msg;
			const toolMsg = msg as ToolResultMessage;
			const raw = joinText(toolMsg);
			if (Buffer.byteLength(raw, "utf8") < minBytes) return msg;

			let cached = this.cache.get(toolMsg);
			if (!cached || cached.episodeId !== episodeId) {
				const target = targets.get(toolMsg.toolCallId) ?? toolMsg.toolName;
				const built = buildCapsule(toolMsg, target, episodeId);
				cached = { episodeId, message: built.message, savedBytes: built.savedBytes };
				this.cache.set(toolMsg, cached);
			}
			if (cached.message === toolMsg) return msg;
			changed = true;
			foldedResults += 1;
			savedBytes += cached.savedBytes;
			touchedEpisodes.add(episodeId);
			return cached.message;
		});

		return {
			messages: changed ? out : messages,
			foldedEpisodes: touchedEpisodes.size,
			foldedResults,
			savedBytes,
		};
	}
}
