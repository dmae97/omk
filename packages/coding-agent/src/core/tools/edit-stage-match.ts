/**
 * Spec 114: staged, unique-only indentation-tolerant matching for the edit tool.
 *
 * Pure OMK-native implementation enabled only when `OMK_EDIT_FUZZY_MATCH=1`.
 * Stage 1 (`exact`) matches verbatim; Stage 2 (`trailing_ws`) matches line-wise
 * ignoring trailing whitespace (with normalized fallback); Stage 3 (`trim`) matches
 * whole lines ignoring leading indentation and re-indents `newText` uniformly.
 */

export const EDIT_FUZZY_MATCH_ENV = "OMK_EDIT_FUZZY_MATCH";

export type EditStageNumber = 1 | 2 | 3;
export type EditStageName = "exact" | "trailing_ws" | "trim";

export interface StageCandidate {
	readonly index: number;
	readonly length: number;
}

export type NormalizedFallbackFinder = (content: string, oldText: string) => readonly StageCandidate[];

export type StagedMatchResult =
	| {
			readonly kind: "unique";
			readonly stage: EditStageNumber;
			readonly stageName: EditStageName;
			readonly index: number;
			readonly length: number;
			readonly replacement: string;
	  }
	| {
			readonly kind: "duplicate";
			readonly stage: EditStageNumber;
			readonly stageName: EditStageName;
			readonly count: number;
	  }
	| { readonly kind: "not_found"; readonly reason: "no_match" | "mixed_indent" };

export class StagedEditMatchError extends Error {
	readonly failureReason: "multiple_matches" | "not_found";
	readonly editIndex: number;
	readonly stage?: EditStageNumber;

	constructor(
		message: string,
		failureReason: "multiple_matches" | "not_found",
		editIndex: number,
		stage?: EditStageNumber,
	) {
		super(message);
		this.name = "StagedEditMatchError";
		this.failureReason = failureReason;
		this.editIndex = editIndex;
		this.stage = stage;
	}
}

interface LineSpan {
	readonly text: string;
	readonly start: number;
	readonly end: number;
}

export function isEditFuzzyMatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[EDIT_FUZZY_MATCH_ENV] === "1";
}

function splitLineSpans(content: string): LineSpan[] {
	const spans: LineSpan[] = [];
	let start = 0;
	for (let i = 0; i <= content.length; i++) {
		if (i === content.length || content.charCodeAt(i) === 10) {
			spans.push({ text: content.slice(start, i), start, end: i });
			start = i + 1;
		}
	}
	return spans;
}

function findNonOverlappingExact(content: string, needle: string): StageCandidate[] {
	const matches: StageCandidate[] = [];
	for (let cursor = 0; cursor <= content.length; ) {
		const idx = content.indexOf(needle, cursor);
		if (idx === -1) break;
		matches.push({ index: idx, length: needle.length });
		cursor = idx + Math.max(1, needle.length);
	}
	return matches;
}

function splitPatternLines(text: string): { readonly lines: string[]; readonly trailingNewline: boolean } {
	return text.endsWith("\n")
		? { lines: text.slice(0, -1).split("\n"), trailingNewline: true }
		: { lines: text.split("\n"), trailingNewline: false };
}

function findLineSequenceMatches(
	fileLines: readonly LineSpan[],
	patternLines: readonly string[],
	normalizeLine: (line: string) => string,
	includeTrailingNewline: boolean,
	contentLength: number,
): StageCandidate[] {
	const count = patternLines.length;
	if (count === 0 || count > fileLines.length) return [];
	const normalizedPattern = patternLines.map(normalizeLine);
	const normalizedFile = fileLines.map((span) => normalizeLine(span.text));
	const matches: StageCandidate[] = [];
	for (let line = 0; line <= normalizedFile.length - count; ) {
		let matched = true;
		for (let offset = 0; offset < count; offset++) {
			if (normalizedFile[line + offset] !== normalizedPattern[offset]) {
				matched = false;
				break;
			}
		}
		if (matched) {
			const first = fileLines[line];
			const last = fileLines[line + count - 1];
			const end = includeTrailingNewline && last.end < contentLength ? last.end + 1 : last.end;
			matches.push({ index: first.start, length: end - first.start });
			line += count;
		} else {
			line += 1;
		}
	}
	return matches;
}

function leadingWhitespace(line: string): string {
	let end = 0;
	while (end < line.length && (line.charCodeAt(end) === 32 || line.charCodeAt(end) === 9)) end += 1;
	return line.slice(0, end);
}

function analyzeIndent(lines: readonly string[]): { hasSpace: boolean; hasTab: boolean; minLength: number } {
	let hasSpace = false;
	let hasTab = false;
	let minLength = Number.POSITIVE_INFINITY;
	for (const line of lines) {
		if (!line.trim()) continue;
		const ws = leadingWhitespace(line);
		if (ws.includes(" ")) hasSpace = true;
		if (ws.includes("\t")) hasTab = true;
		if (ws.length < minLength) minLength = ws.length;
	}
	return { hasSpace, hasTab, minLength: Number.isFinite(minLength) ? minLength : 0 };
}

export function reindentReplacement(
	matchedText: string,
	oldText: string,
	newText: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: "mixed_indent" } {
	const matchedParts = splitPatternLines(matchedText);
	const fileStats = analyzeIndent(matchedParts.lines);
	const oldStats = analyzeIndent(splitPatternLines(oldText).lines);
	const newParts = splitPatternLines(newText);
	const newStats = analyzeIndent(newParts.lines);
	const usesSpace = fileStats.hasSpace || oldStats.hasSpace || newStats.hasSpace;
	const usesTab = fileStats.hasTab || oldStats.hasTab || newStats.hasTab;
	if (usesSpace && usesTab) return { ok: false, reason: "mixed_indent" };
	const ch = usesTab ? "\t" : " ";
	const delta = fileStats.minLength - oldStats.minLength;
	const out = newParts.lines.map((line) => {
		if (!line.trim()) return "";
		const wsLen = leadingWhitespace(line).length;
		return `${ch.repeat(Math.max(0, wsLen + delta))}${line.slice(wsLen)}`;
	});
	return { ok: true, text: out.join("\n") + (matchedParts.trailingNewline ? "\n" : "") };
}

function stripOuterBlankLines(lines: readonly string[]) {
	let start = 0;
	while (start < lines.length && !lines[start].trim()) start += 1;
	let end = lines.length;
	while (end > start && !lines[end - 1].trim()) end -= 1;
	return { lines: lines.slice(start, end), leadingRemoved: start, trailingRemoved: lines.length - end };
}

function trimMatchingOuterBlankLines(text: string, leadingMax: number, trailingMax: number): string {
	if (leadingMax === 0 && trailingMax === 0) return text;
	const { lines, trailingNewline } = splitPatternLines(text);
	let start = 0;
	while (start < leadingMax && start < lines.length && !lines[start].trim()) start += 1;
	let end = lines.length;
	for (let r = 0; r < trailingMax && end > start && !lines[end - 1].trim(); r++) end -= 1;
	return lines.slice(start, end).join("\n") + (trailingNewline ? "\n" : "");
}

export function findStagedMatch(
	content: string,
	oldText: string,
	newText: string,
	normalizedFallback?: NormalizedFallbackFinder,
): StagedMatchResult {
	const exact = findNonOverlappingExact(content, oldText);
	if (exact.length === 1) return { kind: "unique", stage: 1, stageName: "exact", ...exact[0], replacement: newText };
	if (exact.length > 1) return { kind: "duplicate", stage: 1, stageName: "exact", count: exact.length };

	const fileLines = splitLineSpans(content);
	const oldParts = splitPatternLines(oldText);
	let stage2: readonly StageCandidate[] = findLineSequenceMatches(
		fileLines,
		oldParts.lines,
		(line) => line.trimEnd(),
		oldParts.trailingNewline,
		content.length,
	);
	if (stage2.length === 0 && normalizedFallback) stage2 = normalizedFallback(content, oldText);
	if (stage2.length === 1)
		return { kind: "unique", stage: 2, stageName: "trailing_ws", ...stage2[0], replacement: newText };
	if (stage2.length > 1) return { kind: "duplicate", stage: 2, stageName: "trailing_ws", count: stage2.length };

	const stripped = stripOuterBlankLines(oldParts.lines);
	if (stripped.lines.length === 0) return { kind: "not_found", reason: "no_match" };
	const stage3 = findLineSequenceMatches(
		fileLines,
		stripped.lines,
		(line) => line.trim(),
		oldParts.trailingNewline,
		content.length,
	);
	if (stage3.length === 0) return { kind: "not_found", reason: "no_match" };
	if (stage3.length > 1) return { kind: "duplicate", stage: 3, stageName: "trim", count: stage3.length };

	const hit = stage3[0];
	const matchedText = content.slice(hit.index, hit.index + hit.length);
	const effectiveOld = stripped.lines.join("\n") + (oldParts.trailingNewline ? "\n" : "");
	const effectiveNew = trimMatchingOuterBlankLines(newText, stripped.leadingRemoved, stripped.trailingRemoved);
	const reindented = reindentReplacement(matchedText, effectiveOld, effectiveNew);
	if (!reindented.ok) return { kind: "not_found", reason: reindented.reason };
	return { kind: "unique", stage: 3, stageName: "trim", ...hit, replacement: reindented.text };
}

export function resolveStagedMatches(
	baseContent: string,
	normalizedEdits: readonly { readonly oldText: string; readonly newText: string }[],
	formatNotFound: (editIndex: number) => string,
	formatDuplicate: (editIndex: number, count: number) => string,
	normalizedFallback: NormalizedFallbackFinder,
): {
	readonly matchedEdits: Array<{ editIndex: number; matchIndex: number; matchLength: number; newText: string }>;
	readonly stages: EditStageNumber[];
} {
	const matchedEdits: Array<{ editIndex: number; matchIndex: number; matchLength: number; newText: string }> = [];
	const stages: EditStageNumber[] = [];
	for (let i = 0; i < normalizedEdits.length; i++) {
		const res = findStagedMatch(
			baseContent,
			normalizedEdits[i].oldText,
			normalizedEdits[i].newText,
			normalizedFallback,
		);
		if (res.kind === "not_found") {
			const suffix =
				res.reason === "mixed_indent"
					? " (stage trim: mixed tabs/spaces)"
					: " (no match at any stage: exact, trailing_ws, trim)";
			throw new StagedEditMatchError(`${formatNotFound(i)}${suffix}`, "not_found", i);
		}
		if (res.kind === "duplicate") {
			throw new StagedEditMatchError(
				`${formatDuplicate(i, res.count)} (matched at stage ${res.stageName})`,
				"multiple_matches",
				i,
				res.stage,
			);
		}
		stages.push(res.stage);
		matchedEdits.push({ editIndex: i, matchIndex: res.index, matchLength: res.length, newText: res.replacement });
	}
	return { matchedEdits, stages };
}
