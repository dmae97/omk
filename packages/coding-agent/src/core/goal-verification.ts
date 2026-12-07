/**
 * Acceptance checks for durable goals.
 *
 * A goal's acceptance check is one command the user approved. It runs through
 * the receipt-bound local bash path under the session's default sandbox policy,
 * and the strict evidence gate decides whether its receipt passed. The state of
 * the workspace right after the check is recorded so completion can refuse a
 * receipt that no longer describes the files: any tracked edit, new file or HEAD
 * move changes that state. Goal state itself (`.omk/goals`) is excluded.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { EvidenceReceiptStore } from "../guardrails/evidence-receipt-store.ts";
import { ReplayLedgerManager } from "../guardrails/evidence-system.ts";
import { checkReceiptWithStrictGate } from "../guardrails/receipt-gate.ts";
import { VerifiedEvidenceExecutor } from "../guardrails/verified-executor.ts";
import { captureWorkspaceFingerprint } from "../guardrails/workspace-fingerprint.ts";
import type { EvidenceReceiptStatus, WorkspaceScope } from "../types/evidence.ts";
import { stripAnsi } from "../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../utils/shell.ts";
import { DEFAULT_BUILTIN_TOOL_TIMEOUTS } from "./agent-tool-settings.ts";
import type { DurableGoalSnapshot } from "./durable-goal.ts";
import {
	AnchorScanner,
	type DiagnosticOutput,
	GOAL_DIAGNOSTIC_WINDOW_CHARS,
	goalDiagnosticsEnabled,
	sanitizeDiagnosticText,
	utf8Bytes,
} from "./goal-acceptance-diagnostic.ts";
import { createDefaultBashSandboxPreflight, resolveBashSandboxMode } from "./sandbox/default-policy.ts";
import { detectPlatformSandboxBackend } from "./sandbox/macos-probe.ts";
import { type CheckKind, classifyCheckKind, parseTestCounts, type TestCounts } from "./test-counts.ts";
import type { BashSandboxPreflight } from "./tools/bash.ts";
import { executeVerifiedLocalBash } from "./verified-bash-adapter.ts";
import { resolveSessionWorkspaceScopeReport, type SessionScopeCompleteness } from "./verified-bash-runtime.ts";

/** The built-in bash tool's default limit, so a check cannot outlast an ordinary command. */
export const GOAL_ACCEPTANCE_TIMEOUT_MS = DEFAULT_BUILTIN_TOOL_TIMEOUTS.bash ?? 300_000;
/** Dirty paths bound per workspace state; more are reported as `partial_truncated`. */
export const GOAL_SCOPE_MAX_PATHS = 512;
/**
 * Per-git-call bound for the goal binding. The 1.5 s per-bash-call default is exceeded by
 * `git status` on a loaded host, which read as `unavailable` and refused completion. This runs
 * once per acceptance check, so a longer bound costs little; a git that hangs past it still
 * fails closed as `unavailable`.
 */
export const GOAL_SCOPE_GIT_TIMEOUT_MS = 10_000;

const OUTPUT_TAIL_CHARS = 2_000;
/** Spec 100: runner summaries sit at the end of the output; this much is kept only to read counts. */
const COUNT_TAIL_CHARS = 16_000;
const CLAIM_COMMAND_CHARS = 160;
const LANE_ID = "goal-acceptance";

export interface GoalWorkspaceState {
	/** Manifest SHA-256 of HEAD, the dirty set and its contents, goal state excluded. */
	readonly sha256: string;
	readonly completeness: SessionScopeCompleteness;
}

export interface GoalAcceptanceResult {
	readonly receiptId: string;
	/** The receipt's core SHA-256, the digest a goal records as evidence. */
	readonly digest: string;
	readonly capturedAt: string;
	readonly status: EvidenceReceiptStatus;
	readonly exitCode: number | null;
	/** The command exited 0 and the strict evidence gate is open. */
	readonly passed: boolean;
	readonly gateReason: string;
	/** Workspace state right after the check. */
	readonly workspace: GoalWorkspaceState;
	/** Redacted end of the combined output, for the operator only. */
	readonly outputTail: string;
	/** Spec 100: what the approved command is, from its text. */
	readonly checkKind?: CheckKind;
	/** Spec 100: counts from the runner's summary text; absent when unreadable or not a test runner. */
	readonly tests?: TestCounts;
	/** Head/tail window for the spec 094 diagnostic; present only with OMK_GOAL_DIAGNOSTICS on. */
	readonly diagnosticOutput?: DiagnosticOutput;
	/** Set when the command passed but a path locked at approval changed; the result is then not passed. */
	readonly lockViolation?: string;
}

export interface GoalVerifierOptions {
	readonly cwd: string;
	readonly goalKey: string;
	readonly timeoutMs?: number;
	/** Defaults to the preflight every default local shell spawn uses. */
	readonly sandboxPreflight?: () => BashSandboxPreflight | undefined;
}

/** Directory holding the durable goal journal and its acceptance evidence. */
export function goalStateDirectory(cwd: string): string {
	return join(cwd, ".omk", "goals");
}

/** One key per goal instance: a re-created goal with the same id gets a new key. */
export function goalKeyOf(goal: Pick<DurableGoalSnapshot, "ref" | "createdAt">): string {
	return createHash("sha256").update(`${goal.ref.id}\0${goal.createdAt}`).digest("hex").slice(0, 16);
}

/**
 * Directories under `<cwd>/.omk` that omk itself writes while a session runs:
 * goal receipts and ledger, per-turn metrics, and per-run journals. They are
 * not task output, and they can change between a check and its completion.
 */
const OMK_OWNED_STATE_DIRS = ["goals", "metrics", "runs"] as const;

/**
 * The session workspace scope without omk's own state, resolved now. Receipts,
 * the ledger, turn metrics and run journals are written while a check runs or
 * right after a turn, so binding them would make a receipt stale the moment it
 * was stored, or right before the goal completes.
 */
function goalWorkspaceScope(cwd: string): {
	readonly scope: WorkspaceScope;
	readonly completeness: SessionScopeCompleteness;
} {
	let excludedRoot: string | undefined;
	let excluded: readonly string[] = [];
	return resolveSessionWorkspaceScopeReport(cwd, {
		maxPaths: GOAL_SCOPE_MAX_PATHS,
		fresh: true,
		gitTimeoutMs: GOAL_SCOPE_GIT_TIMEOUT_MS,
		excludePath: (path, root) => {
			if (root !== excludedRoot) {
				excludedRoot = root;
				excluded = OMK_OWNED_STATE_DIRS.map((dir) =>
					relative(root, canonicalPath(join(cwd, ".omk", dir)))
						.split(sep)
						.join("/"),
				).filter((dir) => dir.length > 0 && !dir.startsWith(".."));
			}
			return excluded.some((dir) => path === dir || path.startsWith(`${dir}/`));
		},
	});
}

/** Capture the goal-relevant workspace state now, bypassing the session scope cache. */
export function captureGoalWorkspace(cwd: string): GoalWorkspaceState {
	const { scope, completeness } = goalWorkspaceScope(cwd);
	return { sha256: captureWorkspaceFingerprint(scope).manifestSha256, completeness };
}

export class GoalVerifier {
	private readonly cwd: string;
	private readonly ledgerGoalId: string;
	private readonly executor: VerifiedEvidenceExecutor;
	private readonly timeoutMs: number;
	private readonly sandboxPreflight: () => BashSandboxPreflight | undefined;

	constructor(options: GoalVerifierOptions) {
		const evidenceDir = join(goalStateDirectory(options.cwd), "evidence", options.goalKey);
		this.cwd = options.cwd;
		this.ledgerGoalId = `goal-${options.goalKey}`;
		this.executor = new VerifiedEvidenceExecutor({
			store: new EvidenceReceiptStore(join(evidenceDir, "receipts")),
			ledger: new ReplayLedgerManager(this.ledgerGoalId, join(evidenceDir, "ledger", "events.jsonl")),
		});
		this.timeoutMs = options.timeoutMs ?? GOAL_ACCEPTANCE_TIMEOUT_MS;
		this.sandboxPreflight = options.sandboxPreflight ?? (() => defaultSandboxPreflight(options.cwd));
	}

	/** Run the check once. Throws when it cannot run at all, for example when the sandbox refuses it. */
	async run(command: string, signal?: AbortSignal, onOutput?: (data: Buffer) => void): Promise<GoalAcceptanceResult> {
		const claim = `goal acceptance: ${command.slice(0, CLAIM_COMMAND_CHARS)}`;
		const tail = new OutputTail(OUTPUT_TAIL_CHARS, goalDiagnosticsEnabled() ? GOAL_DIAGNOSTIC_WINDOW_CHARS : 0);
		const countTail = new OutputTail(COUNT_TAIL_CHARS);
		const sandboxPolicy = this.sandboxPreflight();
		const execution = await executeVerifiedLocalBash({
			evidenceExecutor: this.executor,
			goalId: this.ledgerGoalId,
			laneId: LANE_ID,
			claim,
			script: command,
			cwd: this.cwd,
			timeoutMs: this.timeoutMs,
			workspaceScope: goalWorkspaceScope(this.cwd).scope,
			executor: "ci-runner",
			...(sandboxPolicy !== undefined ? { sandboxPolicy } : {}),
			...(signal !== undefined ? { signal } : {}),
			onData: (data) => {
				tail.push(data);
				countTail.push(data);
				onOutput?.(data);
			},
		});
		const { gate, passed } = checkReceiptWithStrictGate({
			executor: this.executor,
			goalId: this.ledgerGoalId,
			claim,
			category: "feature",
			finalRisk: "The receipt covers the workspace state captured right after the check; later edits make it stale.",
			execution,
		});
		const { core, envelope } = execution.receipt;
		const checkKind = classifyCheckKind(command);
		const tests = checkKind === "test_runner" ? parseTestCounts(countTail.text(), command) : undefined;
		return {
			receiptId: core.receiptId,
			digest: envelope.coreSha256,
			capturedAt: core.finishedAt,
			status: core.status,
			exitCode: core.exitCode,
			passed,
			gateReason: gate.reason,
			workspace: captureGoalWorkspace(this.cwd),
			outputTail: tail.text(),
			checkKind,
			...(tests !== undefined ? { tests } : {}),
			...(tail.capturesDiagnostic ? { diagnosticOutput: tail.diagnostic() } : {}),
		};
	}

	/** The stored receipt still validates, passed, and carries `digest`. */
	receiptMatches(receiptId: string, digest: string): boolean {
		try {
			const receipt = this.executor.resolveReceipt(receiptId);
			return receipt.envelope.coreSha256 === digest && receipt.core.status === "passed";
		} catch {
			return false;
		}
	}
}

function defaultSandboxPreflight(cwd: string): BashSandboxPreflight | undefined {
	const mode = resolveBashSandboxMode();
	return mode === "off" ? undefined : createDefaultBashSandboxPreflight(cwd, mode, detectPlatformSandboxBackend());
}

function canonicalPath(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch {
		// The goal directory may not exist yet; canonicalize the nearest existing parent.
		const parent = dirname(absolute);
		return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
	}
}

class OutputTail {
	private readonly decoder = new TextDecoder();
	private readonly limit: number;
	private readonly window: number;
	private buffer = "";
	private head = "";
	private totalChars = 0;
	private totalBytes = 0;
	private readonly anchor = new AnchorScanner();

	/** `window` > 0 also keeps the head of the output and its size for the spec 094 diagnostic. */
	constructor(limit: number, window = 0) {
		this.limit = limit;
		this.window = window;
	}

	get capturesDiagnostic(): boolean {
		return this.window > 0;
	}

	push(data: Buffer): void {
		const text = sanitizeBinaryOutput(stripAnsi(this.decoder.decode(data, { stream: true }))).replace(/\r/g, "");
		this.buffer = (this.buffer + text).slice(-Math.max(this.limit, this.window) * 2);
		if (this.window > 0) {
			if (this.head.length < this.window * 2) this.head = (this.head + text).slice(0, this.window * 2);
			this.totalChars += text.length;
			this.totalBytes += utf8Bytes(text);
			this.anchor.push(sanitizeDiagnosticText(text));
		}
	}

	text(): string {
		return this.buffer.slice(-this.limit).trim();
	}

	/** Same treatment as `text()`, over a head and a tail window. */
	diagnostic(): DiagnosticOutput {
		const complete = this.totalChars <= this.window;
		const head = (complete ? this.buffer : this.head).slice(0, this.window);
		const tail = complete ? head : this.buffer.slice(-this.window);
		const anchor = this.anchor.finish();
		return { head, tail, totalBytes: this.totalBytes, complete, ...(anchor ? { anchor } : {}) };
	}
}
