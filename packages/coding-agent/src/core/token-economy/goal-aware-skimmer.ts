/**
 * Goal-aware structural line skimmer adapted from SWE-Pruner (arXiv:2601.16746).
 * Uses token-boundary IDF weighting against active goal tokens while preserving
 * structural declarations, stack frames, and exact re-read line locators.
 */
import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";

const SKIMMABLE_TOOLS = new Set(["read", "grep", "bash"]);
const STRUCTURAL_RE =
	/^\s*(?:export\b|async\s+function\b|function\b|class\b|interface\b|type\b|const\b|fn\s+|pub\s+fn\b|def\s+|struct\s+|impl\s+|@@|diff --git\b|describe\(|it\(|at\s+\S+:\d+)|(?:Error|FAIL|assert|EXCEPTION|panic|Traceback)/;
const STOP_WORDS = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"that",
	"this",
	"into",
	"have",
	"file",
	"code",
	"true",
	"false",
]);
const TOKEN_BOUNDARY_RE = /[\p{L}\p{N}_-]+/gu;

export interface GoalSkimOptions {
	readonly keepRecent?: number;
	readonly pollingStep?: number;
	readonly minChars?: number;
	readonly targetLineRatio?: number;
	readonly protectedToolCallIds?: ReadonlySet<string>;
}

export interface GoalSkimResult {
	readonly messages: AgentMessage[];
	readonly skimmedCount: number;
	readonly savedBytes: number;
}

function splitIdentifierTokens(text: string): string[] {
	const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
	return spaced
		.toLowerCase()
		.replace(/[^\p{L}\p{N}_-]+/gu, " ")
		.split(/[\s_-]+/)
		.filter((tok) => tok.length >= 3 && !STOP_WORDS.has(tok));
}

function extractGoalTokens(messages: readonly AgentMessage[]): Set<string> {
	const tokens = new Set<string>();
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "user") continue;
		const content = (msg as { content?: unknown }).content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.filter(
								(b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string",
							)
							.map((b) => b.text)
							.join("\n")
					: "";
		for (const tok of splitIdentifierTokens(text).slice(0, 64)) tokens.add(tok);
		break;
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		const content = (msg as { content?: unknown }).content;
		if (Array.isArray(content)) {
			for (const block of content) {
				if (block?.type !== "toolCall") continue;
				const args = block.arguments ? JSON.stringify(block.arguments) : "";
				for (const tok of splitIdentifierTokens(args).slice(0, 24)) tokens.add(tok);
			}
		}
		break;
	}
	return tokens;
}

function joinText(message: ToolResultMessage): string {
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function lineTokenSet(line: string): Set<string> {
	const out = new Set<string>();
	const matches = line
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.match(TOKEN_BOUNDARY_RE);
	if (!matches) return out;
	for (const m of matches) {
		out.add(m);
		if (m.includes("_") || m.includes("-")) {
			for (const sub of m.split(/[_-]+/)) if (sub.length >= 3) out.add(sub);
		}
	}
	return out;
}

/** Skim a single verbose text payload while preserving structural anchors, stack frames, and line markers. */
export function skimTextForGoal(
	text: string,
	goalTokens: ReadonlySet<string>,
	minChars = 4096,
	targetLineRatio = 0.4,
): { readonly text: string; readonly savedBytes: number } {
	if (text.length < minChars) return { text, savedBytes: 0 };
	const lines = text.split("\n");
	if (lines.length <= 48) return { text, savedBytes: 0 };

	const df = new Map<string, number>();
	const lineTokens: Array<Set<string> | null> = new Array(lines.length);
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].trim() || goalTokens.size === 0) {
			lineTokens[i] = null;
			continue;
		}
		const toks = lineTokenSet(lines[i]);
		lineTokens[i] = toks;
		for (const gt of goalTokens) {
			if (toks.has(gt)) df.set(gt, (df.get(gt) ?? 0) + 1);
		}
	}
	const nLines = lines.length;
	const keep = new Uint8Array(nLines);
	const headAnchor = Math.min(8, nLines);
	const tailAnchor = Math.min(8, nLines);
	for (let i = 0; i < headAnchor; i++) keep[i] = 1;
	for (let i = nLines - tailAnchor; i < nLines; i++) keep[i] = 1;

	const budgetLines = Math.max(40, Math.floor(nLines * targetLineRatio));
	const ranked: Array<{ index: number; score: number }> = [];
	for (let i = headAnchor; i < nLines - tailAnchor; i++) {
		let score = STRUCTURAL_RE.test(lines[i]) ? 2.5 : 0;
		const toks = lineTokens[i];
		if (toks && goalTokens.size > 0) {
			let lex = 0;
			for (const gt of goalTokens) {
				if (toks.has(gt)) {
					const docFreq = df.get(gt) ?? 1;
					lex += Math.log(1 + (nLines - docFreq + 0.5) / (docFreq + 0.5));
				}
			}
			score += Math.min(5, lex);
		}
		if (score > 0) ranked.push({ index: i, score });
	}
	ranked.sort((a, b) => b.score - a.score || a.index - b.index);

	let keptCount = headAnchor + tailAnchor;
	for (const entry of ranked) {
		if (keptCount >= budgetLines) break;
		const start = Math.max(0, entry.index - 2);
		const end = Math.min(nLines - 1, entry.index + 2);
		for (let i = start; i <= end; i++) {
			if (keep[i] === 0) {
				keep[i] = 1;
				keptCount += 1;
			}
		}
	}

	const out: string[] = [];
	let i = 0;
	while (i < nLines) {
		if (keep[i] === 1) {
			out.push(lines[i]);
			i += 1;
			continue;
		}
		let j = i;
		while (j < nLines && keep[j] === 0) j += 1;
		const count = j - i;
		if (count <= 2) {
			for (let k = i; k < j; k++) out.push(lines[k]);
		} else {
			out.push(`[... lines ${i + 1}-${j} omitted (${count} lines); read(offset=${i + 1}, limit=${count}) ...]`);
		}
		i = j;
	}
	const next = out.join("\n");
	const beforeBytes = Buffer.byteLength(text, "utf8");
	const afterBytes = Buffer.byteLength(next, "utf8");
	const savedBytes = beforeBytes - afterBytes;
	if (savedBytes < beforeBytes * 0.2) return { text, savedBytes: 0 };
	return { text: next, savedBytes };
}

/** Cache-stable SWE-Pruner skimmer over quantized outbound epochs. */
export class GoalAwareSkimmer {
	private readonly cache = new WeakMap<
		ToolResultMessage,
		{ readonly message: ToolResultMessage; readonly savedBytes: number }
	>();

	skim(messages: AgentMessage[], options: GoalSkimOptions = {}): GoalSkimResult {
		const keepRecent = Math.max(1, options.keepRecent ?? 3);
		const pollingStep = Math.max(1, options.pollingStep ?? 4);
		const minChars = Math.max(512, options.minChars ?? 4096);
		const rawRatio = options.targetLineRatio ?? 0.4;
		const targetRatio = Number.isFinite(rawRatio) ? Math.max(0.05, Math.min(1, rawRatio)) : 0.4;

		const toolIndices: number[] = [];
		for (let i = 0; i < messages.length; i++) if (messages[i].role === "toolResult") toolIndices.push(i);
		const excess = Math.max(0, toolIndices.length - keepRecent);
		const watermark = Math.floor(excess / pollingStep) * pollingStep;
		if (watermark === 0) return { messages, skimmedCount: 0, savedBytes: 0 };

		const eligible = new Set(toolIndices.slice(0, watermark));
		const goalTokens = extractGoalTokens(messages);

		let changed = false;
		let skimmedCount = 0;
		let savedBytes = 0;
		const out = messages.map((msg, index) => {
			if (!eligible.has(index) || msg.role !== "toolResult") return msg;
			const toolMsg = msg as ToolResultMessage;
			if (toolMsg.isError || !SKIMMABLE_TOOLS.has(toolMsg.toolName)) return msg;
			if (options.protectedToolCallIds?.has(toolMsg.toolCallId)) return msg;
			let entry = this.cache.get(toolMsg);
			if (!entry) {
				const raw = joinText(toolMsg);
				const skimmed = skimTextForGoal(raw, goalTokens, minChars, targetRatio);
				if (skimmed.savedBytes > 0) {
					const nonText = toolMsg.content.filter((b) => b.type !== "text");
					entry = {
						message: { ...toolMsg, content: [{ type: "text", text: skimmed.text }, ...nonText] },
						savedBytes: skimmed.savedBytes,
					};
				} else {
					entry = { message: toolMsg, savedBytes: 0 };
				}
				this.cache.set(toolMsg, entry);
			}
			if (entry.message === toolMsg) return msg;
			changed = true;
			skimmedCount += 1;
			savedBytes += entry.savedBytes;
			return entry.message;
		});
		return { messages: changed ? out : messages, skimmedCount, savedBytes };
	}
}
