/**
 * Hash-Anchored Line Edit Verifier (`OMK_HASHLINE_EDIT=1` or
 * `OMK_HARNESS_V32=1`).
 *
 * Clean-room synthesis of SWE-Edit (arXiv:2604.26102) and content-addressed
 * line-anchor patching: annotates lines with deterministic 4-hex-char content
 * hashes (`L:hhhh| ...`) and resolves multi-hunk edits atomically with bounded
 * unique relocation, offset-locked range ends, and fail-closed diagnostics.
 */

import { createHash } from "node:crypto";

export const HASHLINE_EDIT_ENV = "OMK_HASHLINE_EDIT";
export const DEFAULT_HASHLINE_RELOCATE_WINDOW = 12;

export interface HashlineAnchor {
	readonly line: number;
	readonly hash: string;
}

export type HashlineEditOp =
	| {
			readonly op: "replace";
			readonly anchor: HashlineAnchor;
			readonly endAnchor?: HashlineAnchor;
			readonly newLines: readonly string[];
	  }
	| {
			readonly op: "insert_after";
			readonly anchor: HashlineAnchor;
			readonly newLines: readonly string[];
	  }
	| {
			readonly op: "delete";
			readonly anchor: HashlineAnchor;
			readonly endAnchor?: HashlineAnchor;
	  };

export interface HashlineCandidate {
	readonly line: number;
	readonly hash: string;
	readonly preview: string;
}

export type HashlineApplyResult =
	| {
			readonly ok: true;
			readonly content: string;
			readonly appliedCount: number;
			readonly relocatedCount: number;
			readonly eol: "\n" | "\r\n";
	  }
	| {
			readonly ok: false;
			readonly error: string;
			readonly opIndex: number;
			readonly actualAtLine?: HashlineCandidate;
			readonly nearestCandidates: readonly HashlineCandidate[];
	  };

export interface ApplyHashlineOptions {
	readonly relocateWindow?: number;
}

const HEX4_RE = /^[0-9a-f]{4}$/;

export function isHashlineEditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[HASHLINE_EDIT_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_HARNESS_V32?.trim() === "1";
}

export function computeLineHash(lineText: string): string {
	const normalized = lineText.trim();
	const payload = normalized.length === 0 ? "\0empty" : normalized;
	return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 4);
}

function splitPreservingNewline(content: string): {
	readonly lines: string[];
	readonly eol: "\n" | "\r\n";
	readonly trailingNewline: boolean;
} {
	const eol: "\n" | "\r\n" = content.includes("\r\n") ? "\r\n" : "\n";
	if (content.length === 0) return { lines: [], eol, trailingNewline: false };
	const trailingNewline = content.endsWith("\n");
	const raw = content.split(/\r?\n/);
	if (trailingNewline) raw.pop();
	return { lines: raw, eol, trailingNewline };
}

export function formatHashlinedLines(content: string, startLine = 1): string {
	const base = Number.isInteger(startLine) && startLine >= 1 ? startLine : 1;
	const { lines } = splitPreservingNewline(content);
	return lines.map((line, idx) => `${base + idx}:${computeLineHash(line)}| ${line}`).join("\n");
}

function candidateFor(lines: readonly string[], hashes: readonly string[], idx: number): HashlineCandidate {
	const raw = lines[idx] ?? "";
	const preview = raw.length > 80 ? `${raw.slice(0, 77)}...` : raw;
	return { line: idx + 1, hash: hashes[idx] ?? "0000", preview };
}

function resolveAnchor(
	lines: readonly string[],
	hashes: readonly string[],
	anchor: HashlineAnchor,
	window: number,
):
	| { readonly ok: true; readonly index: number; readonly relocated: boolean }
	| {
			readonly ok: false;
			readonly error: string;
			readonly actualAtLine?: HashlineCandidate;
			readonly nearestCandidates: readonly HashlineCandidate[];
	  } {
	const targetHash = typeof anchor.hash === "string" ? anchor.hash.trim().toLowerCase() : "";
	if (!Number.isInteger(anchor.line) || anchor.line < 1 || lines.length === 0) {
		return {
			ok: false,
			error: `Anchor line ${String(anchor.line)} out of bounds (1..${lines.length}).`,
			nearestCandidates: [],
		};
	}
	if (!HEX4_RE.test(targetHash)) {
		return {
			ok: false,
			error: `Malformed anchor hash "${String(anchor.hash)}" (expected 4 lowercase hex chars).`,
			actualAtLine: anchor.line <= lines.length ? candidateFor(lines, hashes, anchor.line - 1) : undefined,
			nearestCandidates: [],
		};
	}
	if (anchor.line > lines.length + window) {
		return {
			ok: false,
			error: `Anchor line ${String(anchor.line)} out of bounds (1..${lines.length}).`,
			nearestCandidates: [],
		};
	}
	const exactIdx = anchor.line - 1;
	if (exactIdx < lines.length && hashes[exactIdx] === targetHash) {
		return { ok: true, index: exactIdx, relocated: false };
	}

	const lo = Math.max(0, exactIdx - window);
	const hi = Math.min(lines.length - 1, exactIdx + window);
	const matches: number[] = [];
	for (let i = lo; i <= hi; i += 1) {
		if (hashes[i] === targetHash) matches.push(i);
	}
	matches.sort((a, b) => Math.abs(a - exactIdx) - Math.abs(b - exactIdx) || a - b);
	if (matches.length === 1) {
		return { ok: true, index: matches[0], relocated: true };
	}
	const nearestCandidates = matches.slice(0, 3).map((idx) => candidateFor(lines, hashes, idx));
	const actualAtLine = exactIdx < lines.length ? candidateFor(lines, hashes, exactIdx) : undefined;
	const reason =
		matches.length === 0
			? `Hash mismatch at line ${anchor.line}: expected ${targetHash}, found ${actualAtLine?.hash ?? "EOF"}.`
			: `Ambiguous relocated hash ${targetHash} near line ${anchor.line}: ${matches.length} candidates in +- ${window} lines.`;
	return {
		ok: false,
		error: reason,
		actualAtLine,
		nearestCandidates,
	};
}

interface ResolvedSpanOp {
	readonly opIndex: number;
	readonly kind: HashlineEditOp["op"];
	readonly startIdx: number;
	readonly endIdx: number;
	readonly newLines: readonly string[];
	readonly relocated: boolean;
}

export function applyHashlineEdits(
	content: string,
	ops: readonly HashlineEditOp[],
	options: ApplyHashlineOptions = {},
): HashlineApplyResult {
	const { lines, eol, trailingNewline } = splitPreservingNewline(content);
	if (ops.length === 0) return { ok: true, content, appliedCount: 0, relocatedCount: 0, eol };
	const window =
		Number.isFinite(options.relocateWindow) && (options.relocateWindow ?? -1) >= 0
			? Math.trunc(options.relocateWindow!)
			: DEFAULT_HASHLINE_RELOCATE_WINDOW;
	const hashes = lines.map((l) => computeLineHash(l));
	const resolved: ResolvedSpanOp[] = [];

	for (let opIndex = 0; opIndex < ops.length; opIndex += 1) {
		const op = ops[opIndex];
		const startRes = resolveAnchor(lines, hashes, op.anchor, window);
		if (!startRes.ok) {
			return {
				ok: false,
				error: startRes.error,
				opIndex,
				actualAtLine: startRes.actualAtLine,
				nearestCandidates: startRes.nearestCandidates,
			};
		}
		let endIdx = startRes.index;
		const relocated = startRes.relocated;
		if ((op.op === "replace" || op.op === "delete") && op.endAnchor) {
			const endHash = typeof op.endAnchor.hash === "string" ? op.endAnchor.hash.trim().toLowerCase() : "";
			if (!Number.isInteger(op.endAnchor.line) || op.endAnchor.line < op.anchor.line) {
				return {
					ok: false,
					error: `End anchor line ${String(op.endAnchor.line)} precedes start anchor line ${op.anchor.line}.`,
					opIndex,
					nearestCandidates: [],
				};
			}
			if (!HEX4_RE.test(endHash)) {
				return {
					ok: false,
					error: `End anchor malformed hash "${String(op.endAnchor.hash)}" (expected 4 lowercase hex chars).`,
					opIndex,
					nearestCandidates: [],
				};
			}
			// Lock endAnchor strictly to startAnchor's preserved relative span length so drift never silently expands deletes/replaces.
			const expectedEndIdx = startRes.index + (op.endAnchor.line - op.anchor.line);
			if (expectedEndIdx >= lines.length || hashes[expectedEndIdx] !== endHash) {
				const actualEnd = expectedEndIdx < lines.length ? candidateFor(lines, hashes, expectedEndIdx) : undefined;
				return {
					ok: false,
					error: `End anchor mismatch at expected line ${expectedEndIdx + 1}: expected ${endHash}, found ${actualEnd?.hash ?? "EOF"}.`,
					opIndex,
					actualAtLine: actualEnd,
					nearestCandidates: [],
				};
			}
			endIdx = expectedEndIdx;
		}
		resolved.push({
			opIndex,
			kind: op.op,
			startIdx: startRes.index,
			endIdx,
			newLines: op.op === "delete" ? [] : op.newLines,
			relocated,
		});
	}

	const sortedAsc = [...resolved].sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);
	for (let i = 1; i < sortedAsc.length; i += 1) {
		const prev = sortedAsc[i - 1];
		const cur = sortedAsc[i];
		const overlaps =
			prev.kind === "insert_after" && cur.kind === "insert_after"
				? prev.startIdx === cur.startIdx
				: cur.startIdx <= prev.endIdx;
		if (overlaps) {
			return {
				ok: false,
				error: `Overlapping edit spans between op #${prev.opIndex} (${prev.startIdx + 1}..${prev.endIdx + 1}) and op #${cur.opIndex} (${cur.startIdx + 1}..${cur.endIdx + 1}).`,
				opIndex: cur.opIndex,
				nearestCandidates: [],
			};
		}
	}

	const mutable = [...lines];
	let relocatedCount = 0;
	for (const item of [...sortedAsc].reverse()) {
		if (item.relocated) relocatedCount += 1;
		if (item.kind === "insert_after") {
			mutable.splice(item.startIdx + 1, 0, ...item.newLines);
		} else {
			mutable.splice(item.startIdx, item.endIdx - item.startIdx + 1, ...item.newLines);
		}
	}

	const joined = mutable.join(eol);
	const outContent = mutable.length === 0 ? "" : trailingNewline ? `${joined}${eol}` : joined;
	return { ok: true, content: outContent, appliedCount: resolved.length, relocatedCount, eol };
}
