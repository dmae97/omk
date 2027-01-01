/**
 * Deterministic OMK subagent defaults and external frontmatter normalization.
 *
 * Maps heterogeneous agent definitions (user, project, or foreign Claude-style
 * markdown files) onto OMK's canonical tool names, model tiers, workspace
 * isolation modes, thinking levels, and loop-guard turn caps.
 */

import type { ThinkingLevel } from "omk-ai";
import type { LoopGuardCaps } from "../subagent-loop-guard.ts";
import type { ToolName } from "../tools/index.ts";
import type { SubagentArchetype, SubagentSource, SubagentTypeSpec, SubagentWorkspaceMode } from "./types.ts";

export interface RawAgentFrontmatter {
	readonly name?: unknown;
	readonly description?: unknown;
	readonly tools?: unknown;
	readonly excludeTools?: unknown;
	readonly model?: unknown;
	readonly thinking?: unknown;
	readonly acceptanceRole?: unknown;
	readonly toolBudget?: unknown;
	readonly permissions?: unknown;
	readonly allowNestedSubagents?: unknown;
	readonly enableMcpTools?: unknown;
	readonly [key: string]: unknown;
}

const VALID_OMK_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"diagnostics",
	"explore",
]);

const EXTERNAL_TOOL_MAP: Readonly<Record<string, ToolName>> = {
	read: "read",
	grep: "grep",
	glob: "find",
	find: "find",
	ls: "ls",
	bash: "bash",
	edit: "edit",
	multiedit: "edit",
	notebookedit: "edit",
	write: "write",
	diagnostics: "diagnostics",
	explore: "explore",
};

const READ_ONLY_DEFAULTS: readonly ToolName[] = ["read", "grep", "find", "ls", "diagnostics", "explore"];
const WRITE_DEFAULTS: readonly ToolName[] = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"diagnostics",
	"explore",
];
const WRITE_CAPABLE_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>(["edit", "write", "bash"]);
const OMK_MODEL_TIERS: ReadonlySet<string> = new Set(["inherit", "flash_lite", "flash", "pro"]);
const VALID_THINKING_LEVELS: ReadonlySet<string> = new Set([
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"ultra",
]);

const AUDITOR_RE = /\b(blind-referee|security|adversary|reviewer|auditor|redteam|code-reviewer)\b/i;
const VERIFIER_RE = /\b(tester|qa|verify|verifier|formal|proof|test-results|api-tester)\b/i;
const SCOUT_NAME_RE =
	/\b(conductor|planner|router|architect|integrator|aggregator|interviewer|ontology|explorer|researcher|crawler|organizer|analyst|coordinator)\b/i;
const HIGH_THINK_BUILDER_RE = /\b(debug|debugger|perf|performance|incident|build-error-resolver|resolver|security)\b/i;
const HIGH_THINK_SCOUT_RE = /\b(architect|planner|oracle)\b/i;

function extractRawToolTokens(raw: unknown): string[] {
	if (Array.isArray(raw)) {
		return raw.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
	}
	if (raw && typeof raw === "object") {
		const out: string[] = [];
		for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
			if (value) out.push(key.trim());
		}
		return out;
	}
	if (typeof raw === "string") {
		return raw
			.split(/[\n,]+/)
			.map((item) => item.trim().replace(/^-\s+/, "").trim())
			.filter(Boolean);
	}
	return [];
}

/** Normalize CSV, YAML array, or boolean map tool declarations to canonical OMK ToolName values. */
export function normalizeExternalToolNames(raw: unknown): ToolName[] {
	const out: ToolName[] = [];
	const seen = new Set<ToolName>();
	for (const token of extractRawToolTokens(raw)) {
		const base = token.includes(":") ? token.split(":", 1)[0].trim().toLowerCase() : token.toLowerCase();
		if (base.startsWith("pi-") || base.startsWith("mcp__")) continue;
		const mapped = EXTERNAL_TOOL_MAP[base];
		if (mapped && VALID_OMK_TOOLS.has(mapped) && !seen.has(mapped)) {
			seen.add(mapped);
			out.push(mapped);
		}
	}
	return out;
}

/**
 * Normalize model frontmatter to an OMK tier (`inherit` | `flash_lite` | `flash` | `pro`)
 * or explicit `provider/modelId`. Foreign bare aliases (`sonnet`, `haiku`, `opus`, `gpt-*`,
 * `claude-*`, `auto`, `default`) fall back to `inherit` so the child uses OMK's active session model.
 */
export function normalizeSubagentModelTier(rawModel: unknown): string {
	if (typeof rawModel !== "string") return "inherit";
	const trimmed = rawModel.trim();
	if (!trimmed) return "inherit";
	const lower = trimmed.toLowerCase();
	if (OMK_MODEL_TIERS.has(lower)) return lower;
	if (trimmed.includes("/")) {
		const slash = trimmed.indexOf("/");
		const provider = trimmed.slice(0, slash).trim();
		const modelId = trimmed.slice(slash + 1).trim();
		if (provider && modelId) return `${provider}/${modelId}`;
	}
	return "inherit";
}

/** Classify a subagent into one of the four OMK archetypes. */
export function inferSubagentArchetype(input: {
	readonly name: string;
	readonly description: string;
	readonly tools: readonly ToolName[];
	readonly acceptanceRole?: string;
}): SubagentArchetype {
	const text = `${input.name} ${input.description}`;
	if (AUDITOR_RE.test(text)) return "adversarial_auditor";
	if (VERIFIER_RE.test(text)) return "formal_verifier";
	if (SCOUT_NAME_RE.test(input.name)) return "readonly_scout";
	const hasWrite = input.acceptanceRole === "writer" || input.tools.some((t) => t === "edit" || t === "write");
	return hasWrite ? "mutating_builder" : "readonly_scout";
}

function parseHardTurnCap(rawBudget: unknown, fallback: number): number {
	let parsed: unknown = rawBudget;
	if (typeof rawBudget === "string" && rawBudget.trim()) {
		try {
			parsed = JSON.parse(rawBudget);
		} catch {
			return fallback;
		}
	}
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const hard = Number((parsed as Record<string, unknown>).hard);
		if (Number.isInteger(hard) && hard > 0 && hard <= 200) return hard;
	}
	return fallback;
}

function parseThinkingLevel(raw: unknown): ThinkingLevel | undefined {
	if (typeof raw !== "string") return undefined;
	const lower = raw.trim().toLowerCase();
	return VALID_THINKING_LEVELS.has(lower) ? (lower as ThinkingLevel) : undefined;
}

function defaultCapsForArchetype(archetype: SubagentArchetype, rawBudget: unknown): LoopGuardCaps {
	const fallback =
		archetype === "adversarial_auditor"
			? 40
			: archetype === "formal_verifier"
				? 45
				: archetype === "readonly_scout"
					? 35
					: 55;
	return { maxTurns: parseHardTurnCap(rawBudget, fallback) };
}

function defaultThinkingFor(archetype: SubagentArchetype, name: string, rawThinking: unknown): ThinkingLevel {
	const explicit = parseThinkingLevel(rawThinking);
	if (explicit) return explicit;
	if (archetype === "adversarial_auditor" || archetype === "formal_verifier") return "high";
	if (archetype === "readonly_scout") return HIGH_THINK_SCOUT_RE.test(name) ? "high" : "low";
	return HIGH_THINK_BUILDER_RE.test(name) ? "high" : "medium";
}

/** Convert a raw discovered markdown definition into a fully defaulted OMK SubagentTypeSpec. */
export function applyOmkSubagentDefaults(input: {
	readonly name: string;
	readonly description: string;
	readonly systemPrompt: string;
	readonly frontmatter: RawAgentFrontmatter;
	readonly source: Extract<SubagentSource, "user" | "project" | "external">;
}): SubagentTypeSpec {
	const fm = input.frontmatter;
	const acceptanceRole = typeof fm.acceptanceRole === "string" ? fm.acceptanceRole.trim().toLowerCase() : undefined;
	const normalizedTools = normalizeExternalToolNames(fm.tools);
	const excluded = new Set(normalizeExternalToolNames(fm.excludeTools));
	const filteredTools = normalizedTools.filter((tool) => !excluded.has(tool));
	const archetype = inferSubagentArchetype({
		name: input.name,
		description: input.description,
		tools: filteredTools,
		acceptanceRole,
	});
	const permissions =
		fm.permissions && typeof fm.permissions === "object" && !Array.isArray(fm.permissions)
			? (fm.permissions as Record<string, unknown>)
			: undefined;
	const deniedTools = new Set<string>();
	if (permissions?.write === "deny") deniedTools.add("write");
	if (permissions?.edit === "deny") deniedTools.add("edit");
	const permittedTools = filteredTools.filter((tool) => !deniedTools.has(tool));
	const deniesAllWrite = permissions?.write === "deny" && permissions?.edit === "deny";
	const rawAllowsWrite =
		!deniesAllWrite &&
		acceptanceRole !== "read-only" &&
		archetype !== "adversarial_auditor" &&
		(archetype === "mutating_builder" ||
			acceptanceRole === "writer" ||
			permittedTools.some((tool) => tool === "edit" || tool === "write"));
	const allowedTools = rawAllowsWrite
		? permittedTools.length > 0
			? permittedTools
			: WRITE_DEFAULTS.filter((tool) => !deniedTools.has(tool))
		: (permittedTools.length > 0 ? permittedTools : [...READ_ONLY_DEFAULTS]).filter(
				(tool) => !WRITE_CAPABLE_TOOLS.has(tool),
			);
	const defaultWorkspaceMode: SubagentWorkspaceMode = rawAllowsWrite ? "share" : "inherit";
	const defaultModelTier = normalizeSubagentModelTier(fm.model);
	const defaultThinkingLevel = defaultThinkingFor(archetype, input.name, fm.thinking);
	const defaultCaps = defaultCapsForArchetype(archetype, fm.toolBudget);
	return {
		name: input.name,
		description: input.description,
		systemPrompt: input.systemPrompt,
		enableWriteTools: rawAllowsWrite,
		enableMcpTools: fm.enableMcpTools === true || fm.enableMcpTools === "true",
		enableSubagentTools: fm.allowNestedSubagents === true || fm.allowNestedSubagents === "true",
		allowedTools,
		defaultModelTier,
		defaultWorkspaceMode,
		defaultThinkingLevel,
		defaultCaps,
		archetype,
		source: input.source,
		builtIn: false,
	};
}
