/**
 * Scoped Sub-Trajectory Context Folding (`OMK_CONTEXT_FOLDING=1` or
 * `OMK_HARNESS_V32=1`).
 *
 * Clean-room implementation inspired by Context-Folding (arXiv:2510.11967) and
 * Agentic Context Management: allows exploratory tool trajectories to branch,
 * accumulate bounded telemetry, and fold back into a single receipt-signed
 * summary (`<= 400` tokens) while preserving pinned system/goal invariants and
 * active failure signatures.
 */

import { createHash } from "node:crypto";
import { estimateTextTokens } from "./text-token-estimate.ts";

export const CONTEXT_FOLDING_ENV = "OMK_CONTEXT_FOLDING";
export const CONTEXT_FOLD_RECEIPT_SCHEMA = "omk-context-fold-1" as const;
export const MAX_FOLD_DEPTH = 4;
export const MAX_OPEN_BRANCHES = 16;
export const MAX_FOLD_SUMMARY_TOKENS = 400;

export type ContextBranchState = "open" | "folded" | "aborted";
export type ContextFoldOutcome = "resolved" | "blocked" | "aborted";

export interface BeginContextBranchInput {
	readonly label: string;
	readonly goal: string;
	readonly parentId?: string;
}

export interface ContextBranchStep {
	readonly toolName: string;
	readonly summary: string;
	readonly touchedFiles?: readonly string[];
	readonly errorSignature?: string;
	readonly rawTokens: number;
}

export interface FoldContextBranchInput {
	readonly outcome: Exclude<ContextFoldOutcome, "aborted">;
	readonly conclusion: string;
	readonly citations?: readonly string[];
}

export interface FoldedTrajectoryReceipt {
	readonly schema: typeof CONTEXT_FOLD_RECEIPT_SCHEMA;
	readonly branchId: string;
	readonly label: string;
	readonly outcome: ContextFoldOutcome;
	readonly conclusion: string;
	readonly stepCount: number;
	readonly rawTokensFolded: number;
	readonly summaryTokens: number;
	readonly maxSummaryTokens: number;
	readonly tokensSaved: number;
	readonly touchedFiles: readonly string[];
	readonly activeErrorSignatures: readonly string[];
	readonly citations: readonly string[];
	readonly receiptSha256: string;
}

export interface FoldableMessage {
	readonly role: string;
	readonly content: string;
	readonly pinned?: boolean;
}

interface InternalBranch {
	readonly id: string;
	readonly label: string;
	readonly goal: string;
	readonly parentId?: string;
	readonly depth: number;
	state: ContextBranchState;
	stepCount: number;
	rawTokens: number;
	readonly touchedFiles: Set<string>;
	readonly errorSignatures: Set<string>;
}

export function isContextFoldingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[CONTEXT_FOLDING_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_HARNESS_V32?.trim() === "1";
}

function cleanLine(raw: string, maxChars: number): string {
	const clean = raw.replace(/\0/g, "").replace(/\s+/g, " ").trim();
	return clean.length > maxChars ? `${clean.slice(0, Math.max(0, maxChars - 3))}...` : clean;
}

function clampToTokenBudget(text: string, maxTokens: number): string {
	if (estimateTextTokens(text).tokens <= maxTokens) return text;
	let lo = 0;
	let hi = text.length;
	let best = "";
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const safeEnd =
			mid > 0 && mid < text.length && text.charCodeAt(mid - 1) >= 0xd800 && text.charCodeAt(mid - 1) <= 0xdbff
				? mid - 1
				: mid;
		const candidate = `${text.slice(0, safeEnd).trimEnd()}...`;
		if (estimateTextTokens(candidate).tokens <= maxTokens) {
			best = candidate;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best;
}

export function formatFoldedReceipt(receipt: FoldedTrajectoryReceipt, maxTokens?: number): string {
	const budget = boundedInt(maxTokens ?? receipt.maxSummaryTokens, 64, MAX_FOLD_SUMMARY_TOKENS);
	const parts = [
		`[Folded branch ${receipt.branchId} (${receipt.label}) | outcome=${receipt.outcome} | steps=${receipt.stepCount} | saved=${receipt.tokensSaved} tok | sha=${receipt.receiptSha256.slice(0, 12)}]`,
	];
	// Prioritize active errors, files, and citations BEFORE conclusion so active failure signals are never truncated first.
	if (receipt.activeErrorSignatures.length > 0)
		parts.push(`Active errors: ${receipt.activeErrorSignatures.slice(0, 4).join(", ")}`);
	if (receipt.touchedFiles.length > 0) parts.push(`Files: ${receipt.touchedFiles.slice(0, 8).join(", ")}`);
	if (receipt.citations.length > 0) parts.push(`Citations: ${receipt.citations.slice(0, 8).join(", ")}`);
	parts.push(receipt.conclusion);
	return clampToTokenBudget(parts.join("\n"), budget);
}

function boundedInt(val: number | undefined, min: number, fallback: number): number {
	return Number.isFinite(val) && (val ?? 0) >= min ? Math.trunc(val!) : fallback;
}

export class ContextFoldingManager {
	private readonly branches = new Map<string, InternalBranch>();
	private readonly receipts = new Map<string, FoldedTrajectoryReceipt>();
	private readonly abortedFingerprints = new Set<string>();
	private seq = 0;
	private readonly maxDepth: number;
	private readonly maxOpen: number;
	private readonly maxSummaryTokens: number;

	constructor(
		options: { readonly maxDepth?: number; readonly maxOpen?: number; readonly maxSummaryTokens?: number } = {},
	) {
		this.maxDepth = boundedInt(options.maxDepth, 1, MAX_FOLD_DEPTH);
		this.maxOpen = boundedInt(options.maxOpen, 1, MAX_OPEN_BRANCHES);
		this.maxSummaryTokens = boundedInt(options.maxSummaryTokens, 64, MAX_FOLD_SUMMARY_TOKENS);
	}

	private requireOpen(branchId: string, action: string): InternalBranch {
		const branch = this.branches.get(branchId);
		if (!branch || branch.state !== "open")
			throw new Error(`Cannot ${action} missing or closed branch "${branchId}".`);
		return branch;
	}

	beginBranch(input: BeginContextBranchInput): string {
		const openCount = [...this.branches.values()].filter((b) => b.state === "open").length;
		if (openCount >= this.maxOpen) throw new Error(`Context folding open branch limit (${this.maxOpen}) reached.`);
		const depth = input.parentId === undefined ? 1 : this.requireOpen(input.parentId, "branch from").depth + 1;
		if (depth > this.maxDepth) throw new Error(`Context folding max nesting depth (${this.maxDepth}) exceeded.`);
		this.seq += 1;
		const id = `fold-${this.seq}`;
		this.branches.set(id, {
			id,
			label: cleanLine(input.label || id, 80) || id,
			goal: cleanLine(input.goal || "", 200),
			parentId: input.parentId,
			depth,
			state: "open",
			stepCount: 0,
			rawTokens: 0,
			touchedFiles: new Set<string>(),
			errorSignatures: new Set<string>(),
		});
		return id;
	}

	recordStep(branchId: string, step: ContextBranchStep): void {
		const branch = this.requireOpen(branchId, "record step on");
		branch.stepCount += 1;
		branch.rawTokens += boundedInt(step.rawTokens, 1, 0);
		for (const f of step.touchedFiles ?? []) {
			const clean = f?.trim();
			if (clean && !clean.includes("\0")) branch.touchedFiles.add(clean);
		}
		if (step.errorSignature?.trim()) branch.errorSignatures.add(cleanLine(step.errorSignature, 120));
	}

	abortBranch(branchId: string, reason: string): FoldedTrajectoryReceipt {
		const branch = this.requireOpen(branchId, "abort");
		this.abortOpenChildren(branchId, `parent ${branchId} aborted`);
		const cleanReason = cleanLine(reason || "aborted", 200);
		this.abortedFingerprints.add(`${branch.label}::${cleanReason}`);
		return this.finalizeBranch(branch, "aborted", cleanReason, []);
	}

	foldBranch(branchId: string, input: FoldContextBranchInput): FoldedTrajectoryReceipt {
		const branch = this.requireOpen(branchId, "fold");
		this.abortOpenChildren(branchId, `unclosed child auto-aborted when parent ${branchId} folded`);
		const citations = [...new Set((input.citations ?? []).map((c) => cleanLine(c, 160)).filter(Boolean))].slice(
			0,
			12,
		);
		return this.finalizeBranch(branch, input.outcome, cleanLine(input.conclusion || "completed", 900), citations);
	}

	hasAbortedFingerprint(label: string, reason: string): boolean {
		return this.abortedFingerprints.has(`${cleanLine(label, 80)}::${cleanLine(reason, 200)}`);
	}
	getBranchState(branchId: string): ContextBranchState | undefined {
		return this.branches.get(branchId)?.state;
	}
	getReceipt(branchId: string): FoldedTrajectoryReceipt | undefined {
		return this.receipts.get(branchId);
	}
	private abortOpenChildren(parentId: string, reason: string): void {
		for (const child of this.branches.values()) {
			if (child.parentId === parentId && child.state === "open") this.abortBranch(child.id, reason);
		}
	}

	private finalizeBranch(
		branch: InternalBranch,
		outcome: ContextFoldOutcome,
		conclusion: string,
		citations: readonly string[],
	): FoldedTrajectoryReceipt {
		branch.state = outcome === "aborted" ? "aborted" : "folded";
		const draft = {
			schema: CONTEXT_FOLD_RECEIPT_SCHEMA,
			branchId: branch.id,
			label: branch.label,
			outcome,
			conclusion: clampToTokenBudget(conclusion, Math.max(48, this.maxSummaryTokens - 80)),
			stepCount: branch.stepCount,
			rawTokensFolded: branch.rawTokens,
			touchedFiles: [...branch.touchedFiles].sort(),
			activeErrorSignatures: [...branch.errorSignatures].sort(),
			citations,
		};
		const receiptSha256 = createHash("sha256").update(JSON.stringify(draft)).digest("hex");
		let summaryTokens = 0;
		let tokensSaved = branch.rawTokens;
		let receipt: FoldedTrajectoryReceipt = {
			...draft,
			summaryTokens,
			maxSummaryTokens: this.maxSummaryTokens,
			tokensSaved,
			receiptSha256,
		};
		for (let pass = 0; pass < 2; pass += 1) {
			summaryTokens = estimateTextTokens(formatFoldedReceipt(receipt, this.maxSummaryTokens)).tokens;
			tokensSaved = Math.max(0, branch.rawTokens - summaryTokens);
			receipt = { ...draft, summaryTokens, maxSummaryTokens: this.maxSummaryTokens, tokensSaved, receiptSha256 };
		}
		this.receipts.set(branch.id, receipt);
		return receipt;
	}
}

export function foldMessageSpan<T extends FoldableMessage>(
	messages: readonly T[],
	startIdx: number,
	endIdx: number,
	receipt: FoldedTrajectoryReceipt,
): FoldableMessage[] {
	if (
		!Number.isInteger(startIdx) ||
		!Number.isInteger(endIdx) ||
		startIdx < 0 ||
		endIdx >= messages.length ||
		startIdx > endIdx
	) {
		throw new RangeError(`Invalid fold message span [${startIdx}, ${endIdx}] for length ${messages.length}.`);
	}
	const preservedPins = messages.slice(startIdx, endIdx + 1).filter((m) => m.pinned === true || m.role === "system");
	return [
		...messages.slice(0, startIdx),
		...preservedPins,
		{ role: "assistant", content: formatFoldedReceipt(receipt) },
		...messages.slice(endIdx + 1),
	];
}
