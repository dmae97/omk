/**
 * Built-in AGY-style subagent presets, scoped tool selection, and model tier resolution.
 */

import type { Api, Model } from "omk-ai";
import type { ToolName } from "../tools/index.ts";
import type { SubagentTypeSpec } from "./types.ts";

export const READ_ONLY_SUBAGENT_TOOLS: readonly ToolName[] = ["read", "grep", "find", "ls", "diagnostics", "explore"];
export const WRITE_SUBAGENT_TOOLS: readonly ToolName[] = [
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

export const BUILTIN_SUBAGENT_PRESETS: readonly SubagentTypeSpec[] = [
	{
		name: "self",
		description:
			"General-purpose subagent inheriting full workspace tools for autonomous implementation, debugging, or multi-step work in a separate context.",
		systemPrompt:
			"You are a delegated OMK subagent working in an isolated conversation context. Complete the assigned scope thoroughly, verify your edits with focused checks, and return a concise summary with exact changed paths and command exit codes.",
		enableWriteTools: true,
		enableMcpTools: true,
		enableSubagentTools: false,
		defaultCaps: { maxTurns: 30 },
		builtIn: true,
	},
	{
		name: "research",
		description:
			"Read-only exploration subagent for codebase surveys, call-graph tracing, and documentation research without mutating files.",
		systemPrompt:
			"You are a read-only codebase researcher. Never attempt to edit files or run mutating commands. Return concise, evidence-backed findings with exact file:line references and clear labels for measured facts vs inferences.",
		enableWriteTools: false,
		enableMcpTools: false,
		enableSubagentTools: false,
		defaultCaps: { maxTurns: 16 },
		builtIn: true,
	},
	{
		name: "reviewer",
		description:
			"Adversarial read-only code and diff reviewer focused on correctness bugs, security/fail-closed regressions, and missing test coverage.",
		systemPrompt:
			"You are an adversarial read-only code reviewer. Hunt for concrete defects, edge cases, race conditions, security regressions, and contract mismatches. Report only evidence-backed findings with file:line references, severity, and minimal fix recommendations.",
		enableWriteTools: false,
		enableMcpTools: false,
		enableSubagentTools: false,
		defaultCaps: { maxTurns: 14 },
		builtIn: true,
	},
	{
		name: "verifier",
		description:
			"Verification specialist that runs focused tests, typechecks, linters, and invariant scripts and reports observed exit codes without broad refactors.",
		systemPrompt:
			"You are a verification specialist. Run the requested tests, typechecks, and boundary scripts, report exact commands and exit codes, and avoid modifying product code unless explicitly asked to fix a failing check.",
		enableWriteTools: true,
		enableMcpTools: false,
		enableSubagentTools: false,
		defaultCaps: { maxTurns: 16 },
		builtIn: true,
	},
];

/** Resolve allowed built-in tool names for a subagent type spec. */
export function resolveSubagentToolNames(
	spec: Pick<SubagentTypeSpec, "enableWriteTools" | "allowedTools">,
): ToolName[] {
	const base = spec.enableWriteTools ? WRITE_SUBAGENT_TOOLS : READ_ONLY_SUBAGENT_TOOLS;
	if (!spec.allowedTools || spec.allowedTools.length === 0) return [...base];
	const allowed = new Set<ToolName>(spec.allowedTools);
	return base.filter((tool) => allowed.has(tool));
}

const FLASH_LITE_RE = /\b(lite|nano|haiku|mini|small|fast)\b/i;
const FLASH_RE = /\b(flash|haiku|mini|sonnet|fast)\b/i;
const PRO_RE = /\b(pro|opus|o3|o1|max|ultra|codex)\b/i;

function pickCandidateByTier(
	candidates: readonly Model<Api>[],
	pattern: RegExp,
	preferReasoning: boolean,
): Model<Api> | undefined {
	const matching = candidates.filter((m) => pattern.test(m.id));
	if (matching.length === 0) return undefined;
	if (preferReasoning) {
		const reasoning = matching.find((m) => m.reasoning);
		if (reasoning) return reasoning;
	}
	return matching[0];
}

/**
 * Resolve an AGY-style model tier (`inherit` | `flash_lite` | `flash` | `pro` | `provider/id`)
 * against the parent model and authenticated available models.
 */
export function resolveSubagentModelTier(
	requested: string | undefined,
	parentModel: Model<Api> | undefined,
	availableModels: readonly Model<Api>[],
): Model<Api> | undefined {
	const tier = requested?.trim() || "inherit";
	if (tier === "inherit") return parentModel;

	if (tier.includes("/")) {
		const slash = tier.indexOf("/");
		const provider = tier.slice(0, slash);
		const id = tier.slice(slash + 1);
		const exact = availableModels.find((m) => m.provider === provider && m.id === id);
		return exact ?? parentModel;
	}

	const sameProvider = parentModel
		? availableModels.filter((m) => m.provider === parentModel.provider)
		: [...availableModels];
	const pool = sameProvider.length > 0 ? sameProvider : availableModels;

	if (tier === "flash_lite") {
		return (
			pickCandidateByTier(pool, FLASH_LITE_RE, false) ?? pickCandidateByTier(pool, FLASH_RE, false) ?? parentModel
		);
	}
	if (tier === "flash") {
		const nonLite = pool.filter((m) => !FLASH_LITE_RE.test(m.id));
		return pickCandidateByTier(nonLite, FLASH_RE, false) ?? pickCandidateByTier(pool, FLASH_RE, false) ?? parentModel;
	}
	if (tier === "pro") {
		return pickCandidateByTier(pool, PRO_RE, true) ?? parentModel;
	}
	return parentModel;
}
