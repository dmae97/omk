/**
 * Fresh-Context Independent Critic for `/goal verify` (arXiv:2610.34577).
 *
 * Opt-in (`OMK_GOAL_CRITIC=1` or `OMK_HARNESS_V32=1`). Runs up to 2 stateless
 * review rounds in a fresh context containing ONLY the objective, bounded
 * workspace diff, and verification receipt (zero main conversation history).
 * Fails closed on tool-call attempts, transport errors, or malformed JSON.
 */

import { execFileSync } from "node:child_process";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "omk-ai";
import { completeSimple } from "omk-ai";

export const GOAL_CRITIC_ENV = "OMK_GOAL_CRITIC";
export const INDEPENDENT_CRITIC_VERDICT_SCHEMA = "omk-judge-verdict-1" as const;
export const DEFAULT_CRITIC_MAX_ROUNDS = 2;
export const DEFAULT_CRITIC_TIMEOUT_MS = 30_000;
export const DEFAULT_CRITIC_MAX_DIFF_CHARS = 16_000;

export function isGoalCriticEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[GOAL_CRITIC_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_HARNESS_V32?.trim() === "1";
}

export type CriticVerdictStatus = "pass" | "fail" | "incomplete";
export type CriticFindingSeverity = "critical" | "major" | "minor";

export interface CriticVerdictFinding {
	readonly severity: CriticFindingSeverity;
	readonly file?: string;
	readonly summary: string;
	readonly evidence: string;
}

export interface IndependentCriticVerdict {
	readonly schema: typeof INDEPENDENT_CRITIC_VERDICT_SCHEMA;
	readonly status: CriticVerdictStatus;
	readonly round: number;
	readonly summary: string;
	readonly findings: readonly CriticVerdictFinding[];
	readonly incompleteReason?: string;
}

export interface IndependentCriticInput {
	readonly objective: string;
	readonly gitDiff: string;
	readonly verifyCommand: string;
	readonly verifyReceiptSummary: string;
	readonly round: number;
	readonly maxRounds?: number;
	readonly failOnIncompleteJudge?: boolean;
	readonly priorFindings?: readonly CriticVerdictFinding[];
}

export type CompleteCriticFn = (
	model: Model<string>,
	context: Context,
	options?: SimpleStreamOptions,
) => Promise<AssistantMessage>;

const CRITIC_SYSTEM_PROMPT = [
	"You are an independent, fresh-context code reviewer auditing a claimed task completion.",
	"You do NOT have access to the author's trajectory. Judge strictly from the objective, git diff, and verification receipt.",
	"Never request tools. Return ONLY a single JSON object matching:",
	'{"schema":"omk-judge-verdict-1","status":"pass"|"fail"|"incomplete","summary":"...","findings":[{"severity":"critical"|"major"|"minor","file":"optional","summary":"...","evidence":"..."}]}',
	'Use status "fail" if the diff misses requirements, weakens tests, introduces bugs, or leaves unverified gaps.',
	'Use status "pass" only when the diff and receipt concretely satisfy the objective.',
].join("\n");

export function captureBoundedGitDiff(cwd: string, maxChars = DEFAULT_CRITIC_MAX_DIFF_CHARS): string {
	const limit = Number.isFinite(maxChars) && maxChars >= 1 ? Math.trunc(maxChars) : DEFAULT_CRITIC_MAX_DIFF_CHARS;
	try {
		const raw = execFileSync("git", ["diff", "HEAD"], {
			cwd,
			encoding: "utf8",
			timeout: 5_000,
			maxBuffer: 2 * 1024 * 1024,
			stdio: ["ignore", "pipe", "ignore"],
		});
		if (raw.length <= limit) return raw;
		return `${raw.slice(0, limit)}\n...[diff truncated at ${limit} chars]`;
	} catch {
		return "";
	}
}

export function buildFreshCriticContext(input: IndependentCriticInput): Context {
	const priorSection =
		input.priorFindings && input.priorFindings.length > 0
			? `\n\nPrior round findings to verify resolved:\n${input.priorFindings.map((f) => `- [${f.severity}] ${f.summary} (${f.evidence})`).join("\n")}`
			: "";
	const userText = [
		`Review round: ${input.round}/${input.maxRounds ?? DEFAULT_CRITIC_MAX_ROUNDS}`,
		`Objective:\n${input.objective}`,
		`Verification command: ${input.verifyCommand}`,
		`Verification receipt:\n${input.verifyReceiptSummary}`,
		`Git diff:\n${input.gitDiff || "(empty diff)"}`,
		priorSection,
	].join("\n\n");

	return {
		systemPrompt: CRITIC_SYSTEM_PROMPT,
		messages: [{ role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() }],
	};
}

function incompleteVerdict(round: number, reason: string): IndependentCriticVerdict {
	return {
		schema: INDEPENDENT_CRITIC_VERDICT_SCHEMA,
		status: "incomplete",
		round,
		summary: `Independent critic incomplete: ${reason}`,
		findings: [],
		incompleteReason: reason,
	};
}

export function parseCriticVerdictFailClosed(rawText: string, round: number): IndependentCriticVerdict {
	const trimmed = rawText.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = (fenced?.[1] ?? trimmed).trim();
	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		return incompleteVerdict(round, "malformed JSON verdict");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return incompleteVerdict(round, "verdict must be JSON object");
	}
	const rec = parsed as Record<string, unknown>;
	if (rec.schema !== INDEPENDENT_CRITIC_VERDICT_SCHEMA) {
		return incompleteVerdict(round, "invalid verdict schema");
	}
	if (rec.status !== "pass" && rec.status !== "fail" && rec.status !== "incomplete") {
		return incompleteVerdict(round, "invalid verdict status");
	}
	if (typeof rec.summary !== "string" || rec.summary.trim().length === 0) {
		return incompleteVerdict(round, "missing verdict summary");
	}
	if (!Array.isArray(rec.findings)) {
		return incompleteVerdict(round, "missing verdict findings array");
	}
	const findings: CriticVerdictFinding[] = [];
	for (const item of rec.findings) {
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return incompleteVerdict(round, "malformed finding item");
		}
		const f = item as Record<string, unknown>;
		if (f.severity !== "critical" && f.severity !== "major" && f.severity !== "minor") {
			return incompleteVerdict(round, "invalid finding severity");
		}
		if (
			typeof f.summary !== "string" ||
			typeof f.evidence !== "string" ||
			f.summary.trim().length === 0 ||
			f.evidence.trim().length === 0
		) {
			return incompleteVerdict(round, "finding requires non-empty summary and evidence");
		}
		findings.push({
			severity: f.severity,
			...(typeof f.file === "string" && f.file.trim().length > 0 ? { file: f.file.trim() } : {}),
			summary: f.summary.trim(),
			evidence: f.evidence.trim(),
		});
	}
	if (rec.status === "pass" && findings.some((f) => f.severity === "critical")) {
		return incompleteVerdict(round, "contradictory pass verdict with critical finding");
	}
	return {
		schema: INDEPENDENT_CRITIC_VERDICT_SCHEMA,
		status: rec.status,
		round,
		summary: rec.summary.trim(),
		findings,
		...(typeof rec.incompleteReason === "string" ? { incompleteReason: rec.incompleteReason } : {}),
	};
}

export interface RunIndependentCriticOptions {
	readonly model: Model<string>;
	readonly apiKey?: string;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly complete?: CompleteCriticFn;
}

export async function runIndependentCritic(
	input: IndependentCriticInput,
	options: RunIndependentCriticOptions,
): Promise<IndependentCriticVerdict> {
	const rawMaxRounds = input.maxRounds ?? DEFAULT_CRITIC_MAX_ROUNDS;
	const maxRounds = Number.isFinite(rawMaxRounds)
		? Math.max(1, Math.min(2, Math.trunc(rawMaxRounds)))
		: DEFAULT_CRITIC_MAX_ROUNDS;
	const round = Number.isFinite(input.round) ? Math.max(1, Math.min(maxRounds, Math.trunc(input.round))) : 1;
	const rawTimeout = options.timeoutMs ?? DEFAULT_CRITIC_TIMEOUT_MS;
	const timeoutMs = Number.isFinite(rawTimeout)
		? Math.min(2_147_483_647, Math.max(1_000, Math.trunc(rawTimeout)))
		: DEFAULT_CRITIC_TIMEOUT_MS;
	const complete = options.complete ?? completeSimple;
	if (options.signal?.aborted) {
		return incompleteVerdict(round, "critic aborted before request");
	}
	const context = buildFreshCriticContext({ ...input, round, maxRounds });

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onParentAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onParentAbort, { once: true });

	try {
		const message = await complete(options.model, context, {
			apiKey: options.apiKey,
			temperature: 0,
			maxTokens: 2_048,
			cacheRetention: "none",
			signal: controller.signal,
		});
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			return incompleteVerdict(round, `critic stopped with ${message.stopReason}`);
		}
		if (message.content.some((part) => part.type === "toolCall")) {
			return incompleteVerdict(round, "critic attempted toolCall in stateless review");
		}
		const text = message.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		return parseCriticVerdictFailClosed(text, round);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return incompleteVerdict(round, `critic call failed: ${msg}`);
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onParentAbort);
	}
}

export function criticVerdictAllowsCompletion(verdict: IndependentCriticVerdict, failOnIncomplete = true): boolean {
	if (verdict.status === "pass") return true;
	if (verdict.status === "incomplete" && !failOnIncomplete) return true;
	return false;
}
