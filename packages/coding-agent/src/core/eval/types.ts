import { isAbsolute } from "node:path";
import type { PromotionReport } from "../performance-upgrade/promotion-gate.ts";

export const EVAL_SUITE_SCHEMA = "omk-eval-suite-1" as const;
export const EVAL_REPORT_SCHEMA = "omk-eval-report-1" as const;
export const EVAL_COMPARE_SCHEMA = "omk-eval-compare-1" as const;

export type EvalSplit = "dev" | "held_out";
export type EvalSplitFilter = EvalSplit | "all";

export interface EvalCommandSpec {
	readonly argv: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly timeoutMs?: number;
}

export interface EvalTaskSpec {
	readonly id: string;
	readonly split: EvalSplit;
	readonly description?: string;
	readonly workdir?: string;
	readonly setup?: EvalCommandSpec;
	readonly run: EvalCommandSpec;
	readonly verify: EvalCommandSpec;
	readonly lockedPaths?: readonly string[];
	readonly timeoutMs?: number;
}

export interface EvalSuiteManifest {
	readonly schema: typeof EVAL_SUITE_SCHEMA;
	readonly suiteId: string;
	readonly description?: string;
	readonly tasks: readonly EvalTaskSpec[];
}

export interface EvalTaskOutcome {
	readonly id: string;
	readonly split: EvalSplit;
	readonly passed: boolean;
	readonly falseCompletion: boolean;
	readonly lockedPathViolations: readonly string[];
	readonly runExitCode: number | null;
	readonly verifyExitCode: number | null;
	readonly timedOut: boolean;
	readonly durationMs: number;
	readonly tokens: number | null;
	readonly error?: string;
}

export interface EvalSplitSummary {
	readonly total: number;
	readonly passed: number;
	readonly failed: number;
	readonly passRate: number;
	readonly falseCompletions: number;
	readonly falseCompletionRate: number;
	readonly medianDurationMs: number;
	readonly medianTokens: number | null;
}

export interface EvalRunReport {
	readonly schema: typeof EVAL_REPORT_SCHEMA;
	readonly suiteId: string;
	readonly suiteDigest: string;
	readonly label: string;
	readonly splitFilter: EvalSplitFilter;
	readonly gitHead: string | null;
	readonly createdAt: string;
	readonly summary: {
		readonly overall: EvalSplitSummary;
		readonly dev: EvalSplitSummary;
		readonly heldOut: EvalSplitSummary;
	};
	readonly tasks: readonly EvalTaskOutcome[];
}

export interface EvalComparisonReport {
	readonly schema: typeof EVAL_COMPARE_SCHEMA;
	readonly suiteId: string;
	readonly suiteDigest: string;
	readonly splitCompared: EvalSplit;
	readonly minHeldOutTasks: number;
	readonly heldOutCount: number;
	readonly baselinePassRate: number;
	readonly candidatePassRate: number;
	readonly accuracyGain: number;
	readonly regressionsOnHeldOut: number;
	readonly falseCompletionDelta: number;
	readonly medianDurationDeltaMs: number;
	readonly tokenSavingsRatio: number | null;
	readonly promotionGate: PromotionReport;
	readonly decision: "promote" | "reject" | "inconclusive";
	readonly reasons: readonly string[];
}

export class EvalValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "EvalValidationError";
	}
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertEval(condition: boolean, message: string): asserts condition {
	if (!condition) throw new EvalValidationError(message);
}

function nonEmptyString(value: unknown, field: string): string {
	assertEval(
		typeof value === "string" && value.trim().length > 0 && !value.includes("\0"),
		`${field} must be non-empty string`,
	);
	return value as string;
}

function optString(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	assertEval(typeof value === "string" && !value.includes("\0"), `${field} must be string`);
	return value as string;
}

function optPosInt(value: unknown, field: string): number | undefined {
	if (value === undefined) return undefined;
	assertEval(typeof value === "number" && Number.isSafeInteger(value) && value > 0, `${field} must be positive int`);
	return value as number;
}

export function assertSafeRelativePath(value: unknown, field: string, allowDot = false): string {
	const raw = nonEmptyString(value, field);
	assertEval(!isAbsolute(raw) && !/^[/\\]|^[A-Za-z]:/.test(raw), `${field} must be relative path`);
	const parts = raw.split(/[/\\]+/).filter(Boolean);
	assertEval(!parts.includes(".."), `${field} must not escape base directory`);
	const normalized = parts.filter((part) => part !== ".").join("/");
	assertEval(normalized.length > 0 || allowDot, `${field} must name path inside base dir`);
	return normalized || ".";
}

function parseCommandSpec(value: unknown, field: string): EvalCommandSpec {
	assertEval(isRecord(value), `${field} must be object`);
	assertEval(Array.isArray(value.argv) && value.argv.length > 0, `${field}.argv must be non-empty array`);
	const argv = value.argv.map((item, idx) => {
		assertEval(
			typeof item === "string" && !item.includes("\0") && (idx > 0 || item.trim().length > 0),
			`${field}.argv[${idx}] invalid`,
		);
		return item as string;
	});
	const cwd = value.cwd === undefined ? undefined : assertSafeRelativePath(value.cwd, `${field}.cwd`, true);
	let env: Record<string, string> | undefined;
	if (value.env !== undefined) {
		assertEval(isRecord(value.env), `${field}.env must be record`);
		env = {};
		for (const [key, val] of Object.entries(value.env)) {
			assertEval(
				typeof val === "string" && !key.includes("\0") && !val.includes("\0"),
				`${field}.env.${key} invalid`,
			);
			env[key] = val as string;
		}
	}
	const timeoutMs = optPosInt(value.timeoutMs, `${field}.timeoutMs`);
	return {
		argv,
		...(cwd !== undefined && { cwd }),
		...(env !== undefined && { env }),
		...(timeoutMs !== undefined && { timeoutMs }),
	};
}

function parseTaskSpec(value: unknown, index: number, seenIds: Set<string>): EvalTaskSpec {
	const field = `tasks[${index}]`;
	assertEval(isRecord(value), `${field} must be object`);
	const id = nonEmptyString(value.id, `${field}.id`);
	assertEval(!seenIds.has(id), `duplicate task id: ${id}`);
	seenIds.add(id);
	assertEval(value.split === "dev" || value.split === "held_out", `${field}.split must be dev or held_out`);
	const description = optString(value.description, `${field}.description`);
	const workdir =
		value.workdir === undefined ? undefined : assertSafeRelativePath(value.workdir, `${field}.workdir`, true);
	const setup = value.setup === undefined ? undefined : parseCommandSpec(value.setup, `${field}.setup`);
	const run = parseCommandSpec(value.run, `${field}.run`);
	const verify = parseCommandSpec(value.verify, `${field}.verify`);
	let lockedPaths: string[] | undefined;
	if (value.lockedPaths !== undefined) {
		assertEval(Array.isArray(value.lockedPaths), `${field}.lockedPaths must be array`);
		lockedPaths = value.lockedPaths.map((entry, idx) =>
			assertSafeRelativePath(entry, `${field}.lockedPaths[${idx}]`),
		);
	}
	const timeoutMs = optPosInt(value.timeoutMs, `${field}.timeoutMs`);
	return {
		id,
		split: value.split as EvalSplit,
		...(description !== undefined && { description }),
		...(workdir !== undefined && { workdir }),
		...(setup !== undefined && { setup }),
		run,
		verify,
		...(lockedPaths !== undefined && { lockedPaths }),
		...(timeoutMs !== undefined && { timeoutMs }),
	};
}

export function parseEvalSuiteManifest(rawJson: string): EvalSuiteManifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJson);
	} catch (error) {
		throw new EvalValidationError(`invalid manifest JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	assertEval(isRecord(parsed), "manifest must be JSON object");
	assertEval(parsed.schema === EVAL_SUITE_SCHEMA, `manifest schema must be "${EVAL_SUITE_SCHEMA}"`);
	const suiteId = nonEmptyString(parsed.suiteId, "suiteId");
	const description = optString(parsed.description, "description");
	assertEval(Array.isArray(parsed.tasks) && parsed.tasks.length > 0, "tasks must be non-empty array");
	const seenIds = new Set<string>();
	const tasks = parsed.tasks.map((task, idx) => parseTaskSpec(task, idx, seenIds));
	return { schema: EVAL_SUITE_SCHEMA, suiteId, ...(description !== undefined && { description }), tasks };
}
