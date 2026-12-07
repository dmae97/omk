import { type EditStageNumber, resolveStagedMatches } from "./edit-stage-match.ts";

export function getNotFoundError(path: string, editIndex: number, totalEdits: number): Error {
	return new Error(
		totalEdits === 1
			? `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`
			: `Could not find edits[${editIndex}] in ${path}. The oldText must match exactly including all whitespace and newlines.`,
	);
}

export function getDuplicateError(path: string, editIndex: number, totalEdits: number, occurrences: number): Error {
	return new Error(
		totalEdits === 1
			? `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`
			: `Found ${occurrences} occurrences of edits[${editIndex}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`,
	);
}

export function getEmptyOldTextError(path: string, editIndex: number, totalEdits: number): Error {
	return new Error(
		totalEdits === 1
			? `oldText must not be empty in ${path}.`
			: `edits[${editIndex}].oldText must not be empty in ${path}.`,
	);
}

export function getNoChangeError(path: string, totalEdits: number): Error {
	return new Error(
		totalEdits === 1
			? `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
			: `No changes made to ${path}. The replacements produced identical content.`,
	);
}

export interface NormalizedSpanMapper<TMap extends { readonly normalized: string }> {
	readonly buildMap: (text: string) => TMap;
	readonly normalize: (text: string) => string;
	readonly mapSpan: (
		map: TMap,
		index: number,
		length: number,
	) => { readonly index: number; readonly matchLength: number };
}

export function resolveNormalizedStagedEdits<TMap extends { readonly normalized: string }>(
	baseContent: string,
	edits: readonly { readonly oldText: string; readonly newText: string }[],
	notFoundMessage: (editIndex: number) => string,
	duplicateMessage: (editIndex: number, count: number) => string,
	mapper: NormalizedSpanMapper<TMap>,
): {
	readonly matchedEdits: Array<{ editIndex: number; matchIndex: number; matchLength: number; newText: string }>;
	readonly stages: EditStageNumber[];
} {
	let contentMap: TMap | undefined;
	const fallback = (text: string, needle: string) => {
		contentMap ??= mapper.buildMap(text);
		const norm = mapper.normalize(needle);
		if (!norm) return [];
		const found: Array<{ index: number; length: number }> = [];
		for (let pos = 0; pos <= contentMap.normalized.length; ) {
			const at = contentMap.normalized.indexOf(norm, pos);
			if (at === -1) break;
			const mapped = mapper.mapSpan(contentMap, at, norm.length);
			found.push({ index: mapped.index, length: mapped.matchLength });
			pos = at + Math.max(1, norm.length);
		}
		return found;
	};
	return resolveStagedMatches(baseContent, edits, notFoundMessage, duplicateMessage, fallback);
}
