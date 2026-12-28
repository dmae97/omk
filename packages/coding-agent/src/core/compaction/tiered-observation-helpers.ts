import type { AgentMessage } from "omk-agent-core";
import type { AssistantMessage, ToolResultMessage } from "omk-ai";
import { estimateTextTokens } from "../tool-morphing/cross-provider-handoff.ts";

const INVARIANT_RE = /(?:\bAGENTS\.md\b|--lock-tests|\/goal\b|<cross_provider_handoff\b|<PARENT_INSTRUCTIONS\b)/;
const VERIFY_CMD_RE = /\b(test|vitest|jest|pytest|cargo\s+test|go\s+test|check|tsc|tsgo|lint|build|mypy|ruff)\b/i;

export interface ToolCallMeta {
	readonly toolName: string;
	readonly path?: string;
	readonly paths: readonly string[];
	readonly readRangeKey?: string;
	readonly isFullRead: boolean;
	readonly commandKey?: string;
	readonly turn: number;
}

export function normalizeCanonicalPath(raw: string): string {
	return raw
		.trim()
		.replace(/\\/g, "/")
		.split("/")
		.filter((seg) => seg.length > 0 && seg !== ".")
		.join("/");
}

export function extractPatchPaths(patch: string): string[] {
	const found = new Set<string>();
	for (const match of patch.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to):\s*(.+)$/gm)) {
		const norm = normalizeCanonicalPath(match[1] ?? "");
		if (norm) found.add(norm);
	}
	return [...found];
}

export function extractText(msg: ToolResultMessage): string {
	return msg.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

export function replaceTextContent(msg: ToolResultMessage, nextText: string): ToolResultMessage {
	const nonText = msg.content.filter((block) => block.type !== "text");
	return { ...msg, content: [{ type: "text", text: nextText }, ...nonText] };
}

function normalizeVerifyCommandKey(command: string | undefined): string | undefined {
	if (!command || !VERIFY_CMD_RE.test(command)) return undefined;
	// The whole command: a pass of another target, directory or `|| true` variant proves nothing about this failure.
	return command.trim().replace(/\s+/g, " ");
}

export function collectToolCallMeta(messages: readonly AgentMessage[]): Map<string, ToolCallMeta> {
	const map = new Map<string, ToolCallMeta>();
	let turn = 0;
	for (const msg of messages) {
		if (msg.role !== "assistant") continue;
		turn += 1;
		const assistant = msg as AssistantMessage;
		for (const block of assistant.content) {
			if (block.type !== "toolCall") continue;
			const args = block.arguments as Record<string, unknown> | undefined;
			const directPath = typeof args?.path === "string" ? normalizeCanonicalPath(args.path) : undefined;
			const patchPaths =
				block.name === "apply_patch" && typeof args?.patch === "string" ? extractPatchPaths(args.patch) : [];
			const paths = directPath ? [directPath, ...patchPaths] : patchPaths;
			const path = paths[0];
			const offset = typeof args?.offset === "number" && Number.isFinite(args.offset) ? args.offset : "all";
			const limit = typeof args?.limit === "number" && Number.isFinite(args.limit) ? args.limit : "all";
			const isFullRead = Boolean(path) && offset === "all" && limit === "all";
			const readRangeKey = path ? `${path}@${offset}:${limit}` : undefined;
			const commandKey =
				block.name === "bash" && typeof args?.command === "string"
					? normalizeVerifyCommandKey(args.command)
					: undefined;
			map.set(block.id, { toolName: block.name, path, paths, readRangeKey, isFullRead, commandKey, turn });
		}
	}
	return map;
}

export function isInvariantMessage(msg: AgentMessage): boolean {
	if (msg.role === "user") {
		const content = (msg as { content?: unknown }).content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.filter((b): b is { type: "text"; text: string } =>
								Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
							)
							.map((b) => b.text)
							.join("\n")
					: "";
		return INVARIANT_RE.test(text);
	}
	if (msg.role === "toolResult") {
		return INVARIANT_RE.test(extractText(msg as ToolResultMessage));
	}
	return false;
}

function collapseRepeatedErrorLines(lines: readonly string[]): string[] {
	const out: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		let end = i + 1;
		while (end < lines.length && lines[end] === line) end += 1;
		const run = end - i;
		if (run >= 3) {
			out.push(line, `[... repeated ${run - 1} more times]`);
		} else {
			for (let k = i; k < end; k += 1) out.push(lines[k]);
		}
		i = end;
	}
	return out;
}

export function capFailureText(text: string, maxTokens: number): string {
	if (estimateTextTokens(text) <= maxTokens) return text;
	const charLimit = Math.max(256, maxTokens * 4);
	const lines = collapseRepeatedErrorLines(text.replace(/\r\n/g, "\n").split("\n"));
	const keyLines = lines.filter((line) => /(error|fail|assert|panic|exception|at\s+|repeated \d+)/i.test(line));
	const chosen = (keyLines.length > 0 ? keyLines : lines.slice(-16)).join("\n");
	if (chosen.length <= charLimit) return chosen;
	const headLen = Math.max(32, Math.floor((charLimit - 20) * 0.45));
	const tailLen = Math.max(32, charLimit - 20 - headLen);
	return `${chosen.slice(0, headLen)}\n...[truncated]...\n${chosen.slice(-tailLen)}`;
}
