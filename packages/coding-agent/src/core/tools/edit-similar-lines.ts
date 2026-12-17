/**
 * Bounded trigram similarity search for edit `not_found` recovery hints.
 *
 * Returns only line-range coordinates and similarity percentages (never raw
 * file text) so recovery feedback stays safe, compact, and fast.
 */

import { normalizeForFuzzyMatch } from "./edit-diff.ts";

export interface SimilarLineRange {
	/** One-based starting line number in the file. */
	readonly offset: number;
	/** Suggested `read` line limit (capped at 20). */
	readonly limit: number;
	/** Similarity score in [0, 1]. */
	readonly score: number;
}

const MAX_SCAN_LINES = 2_000;
const MAX_PATTERN_LINES = 80;
const MIN_SIMILARITY = 0.45;
const MAX_READ_LIMIT = 20;

function normalizeForSimilarity(line: string): string {
	return normalizeForFuzzyMatch(line).trim().replace(/\s+/g, " ").toLowerCase();
}

function trigramCounts(text: string): { readonly counts: Map<string, number>; readonly total: number } {
	const counts = new Map<string, number>();
	if (text.length === 0) return { counts, total: 0 };
	if (text.length < 3) {
		counts.set(text, 1);
		return { counts, total: 1 };
	}
	let total = 0;
	for (let i = 0; i <= text.length - 3; i++) {
		const tri = text.slice(i, i + 3);
		counts.set(tri, (counts.get(tri) ?? 0) + 1);
		total += 1;
	}
	return { counts, total };
}

function diceSimilarity(
	a: { readonly counts: Map<string, number>; readonly total: number },
	b: { readonly counts: Map<string, number>; readonly total: number },
): number {
	if (a.total === 0 || b.total === 0) return 0;
	let overlap = 0;
	const [smaller, larger] = a.counts.size <= b.counts.size ? [a.counts, b.counts] : [b.counts, a.counts];
	for (const [tri, countA] of smaller) {
		const countB = larger.get(tri);
		if (countB !== undefined) overlap += countA < countB ? countA : countB;
	}
	return (2 * overlap) / (a.total + b.total);
}

/** Find up to `maxCandidates` non-overlapping line ranges closest to `oldText`. */
export function findSimilarLineRanges(content: string, oldText: string, maxCandidates = 3): SimilarLineRange[] {
	const rawPatternLines = oldText.endsWith("\n") ? oldText.slice(0, -1).split("\n") : oldText.split("\n");
	if (rawPatternLines.length === 0 || rawPatternLines.length > MAX_PATTERN_LINES) return [];
	const normalizedPatternText = rawPatternLines.map(normalizeForSimilarity).filter(Boolean).join("\n");
	if (normalizedPatternText.length < 3) return [];

	const fileLines = content.split("\n");
	if (fileLines.length === 0 || fileLines.length > MAX_SCAN_LINES) return [];

	const windowLen = Math.min(rawPatternLines.length, fileLines.length);
	const normalizedFileLines = fileLines.map(normalizeForSimilarity);
	const patternGrams = trigramCounts(normalizedPatternText);
	const candidates: SimilarLineRange[] = [];

	for (let start = 0; start <= normalizedFileLines.length - windowLen; start++) {
		const windowText = normalizedFileLines
			.slice(start, start + windowLen)
			.filter(Boolean)
			.join("\n");
		if (windowText.length < 3) continue;
		const score = diceSimilarity(patternGrams, trigramCounts(windowText));
		if (score >= MIN_SIMILARITY) {
			candidates.push({
				offset: start + 1,
				limit: Math.min(MAX_READ_LIMIT, windowLen),
				score,
			});
		}
	}

	candidates.sort((left, right) => right.score - left.score || left.offset - right.offset);
	const picked: SimilarLineRange[] = [];
	for (const candidate of candidates) {
		if (picked.length >= maxCandidates) break;
		const overlaps = picked.some(
			(chosen) => candidate.offset < chosen.offset + windowLen && chosen.offset < candidate.offset + windowLen,
		);
		if (!overlaps) picked.push(candidate);
	}
	return picked;
}
