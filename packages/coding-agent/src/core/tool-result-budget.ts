import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ImageContent, TextContent, ToolResultMessage } from "omk-ai";
import { countCodePoints, pruneToolResultByCodePoints } from "./frontier-harness/codepoint-prune.ts";
import { formatSize } from "./tools/truncate.ts";

export const TOOL_RESULT_BUDGET_ENV = "OMK_TOOL_RESULT_BUDGET";
export const TOOL_RESULT_BUDGET_MAX_CHARS_ENV = "OMK_TOOL_RESULT_BUDGET_MAX_CHARS";
export const DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS = 32_768;
export const MIN_TOOL_RESULT_BUDGET_CODE_POINTS = 4_096;
export const MAX_TOOL_RESULT_BUDGET_CODE_POINTS = 262_144;
// Built-in read and bash enforce their own 50KB/2000-line truncation and artifact spill.
export const DEFAULT_TOOL_RESULT_BUDGET_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["read", "bash"]);

const DEFAULT_HEAD_RATIO = 0.65;
const MARKER_RESERVE_CODE_POINTS = 256;
const MIN_EDGE_CODE_POINTS = 512;
const MIN_EFFECTIVE_MAX_CODE_POINTS = MIN_EDGE_CODE_POINTS * 2 + MARKER_RESERVE_CODE_POINTS;

export interface ToolResultBudgetOptions {
	readonly maxCodePoints?: number;
	readonly headRatio?: number;
	readonly exemptTools?: ReadonlySet<string>;
	readonly spillDir?: string;
	readonly env?: NodeJS.ProcessEnv;
}

export type ToolResultBudgetOutcome =
	| { readonly trimmed: false; readonly content: (TextContent | ImageContent)[] }
	| {
			readonly trimmed: true;
			readonly content: (TextContent | ImageContent)[];
			readonly spillPath: string | undefined;
			readonly originalCodePoints: number;
			readonly savedCodePoints: number;
	  };

export function isToolResultBudgetEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[TOOL_RESULT_BUDGET_ENV]?.trim() === "1";
}

export function resolveToolResultBudgetCodePoints(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[TOOL_RESULT_BUDGET_MAX_CHARS_ENV]?.trim();
	if (!raw || !/^\d+$/.test(raw)) return DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS;
	return Math.min(MAX_TOOL_RESULT_BUDGET_CODE_POINTS, Math.max(MIN_TOOL_RESULT_BUDGET_CODE_POINTS, parsed));
}

function sanitizeToolName(toolName: string): string {
	const cleaned = toolName
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.replace(/^[_-]+|[_-]+$/g, "")
		.slice(0, 40);
	return cleaned.length > 0 ? cleaned : "tool";
}

export function spillToolOutput(toolName: string, fullText: string, baseDir?: string): string | undefined {
	let dir: string | undefined;
	try {
		dir = mkdtempSync(join(baseDir ?? tmpdir(), "omk-tool-spill-"));
		chmodSync(dir, 0o700);
		const safeName = sanitizeToolName(toolName);
		const digest = createHash("sha256").update(fullText, "utf8").digest("hex").slice(0, 12);
		const spillPath = join(dir, `${safeName}-${digest}.txt`);
		writeFileSync(spillPath, fullText, { encoding: "utf8", flag: "wx", mode: 0o600 });
		return spillPath;
	} catch {
		if (dir) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup so spill I/O errors never abort tool execution.
			}
		}
		return undefined;
	}
}

function buildOmissionMarker(
	toolName: string,
	totalCodePoints: number,
	size: string,
	maxCodePoints: number,
	spillPath: string | undefined,
): string {
	if (spillPath) {
		return `\n\n[tool_result_budget: ${toolName} output (${totalCodePoints} chars, ${size}) exceeded ${maxCodePoints}-char limit; middle omitted. Full output saved to ${spillPath} — use read with offset/limit to inspect omitted lines.]\n\n`;
	}
	return `\n\n[tool_result_budget: ${toolName} output (${totalCodePoints} chars, ${size}) exceeded ${maxCodePoints}-char limit; middle omitted.]\n\n`;
}

function resolveMaxCodePoints(options: ToolResultBudgetOptions): number {
	const explicit = options.maxCodePoints;
	if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
		return Math.max(MIN_EFFECTIVE_MAX_CODE_POINTS, Math.floor(explicit));
	}
	return resolveToolResultBudgetCodePoints(options.env ?? process.env);
}

function resolveHeadRatio(headRatio: number | undefined): number {
	if (headRatio === undefined || !Number.isFinite(headRatio)) return DEFAULT_HEAD_RATIO;
	return Math.min(0.9, Math.max(0.1, headRatio));
}

export function enforceToolResultBudget(
	toolName: string,
	content: (TextContent | ImageContent)[],
	options: ToolResultBudgetOptions = {},
): ToolResultBudgetOutcome {
	const exemptTools = options.exemptTools ?? DEFAULT_TOOL_RESULT_BUDGET_EXEMPT_TOOLS;
	if (exemptTools.has(toolName)) {
		return { trimmed: false, content };
	}

	const maxCodePoints = resolveMaxCodePoints(options);
	let total = 0;
	const textParts: string[] = [];
	for (const block of content) {
		if (block.type === "text") {
			total += countCodePoints(block.text);
			textParts.push(block.text);
		}
	}

	if (total <= maxCodePoints) {
		return { trimmed: false, content };
	}

	const fullText = textParts.length === 1 ? textParts[0] : textParts.join("");
	const spillPath = spillToolOutput(toolName, fullText, options.spillDir);
	const size = formatSize(Buffer.byteLength(fullText, "utf8"));
	const headRatio = resolveHeadRatio(options.headRatio);
	const usable = maxCodePoints - MARKER_RESERVE_CODE_POINTS;
	const headCodePoints = Math.min(
		usable - MIN_EDGE_CODE_POINTS,
		Math.max(MIN_EDGE_CODE_POINTS, Math.floor(usable * headRatio)),
	);
	const tailCodePoints = Math.max(MIN_EDGE_CODE_POINTS, usable - headCodePoints);
	const marker = buildOmissionMarker(toolName, total, size, maxCodePoints, spillPath);

	const synthetic: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "",
		toolName,
		content,
		isError: false,
		timestamp: 0,
	};
	const pruned = pruneToolResultByCodePoints(synthetic, {
		minCodePoints: maxCodePoints,
		headCodePoints,
		tailCodePoints,
		marker,
	});
	if (pruned.message === synthetic || pruned.savedCodePoints <= 0) {
		if (spillPath) {
			try {
				rmSync(dirname(spillPath), { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of unused spill directory.
			}
		}
		return { trimmed: false, content };
	}

	return {
		trimmed: true,
		content: pruned.message.content,
		spillPath,
		originalCodePoints: total,
		savedCodePoints: pruned.savedCodePoints,
	};
}
