import { isUtf8 } from "node:buffer";

/**
 * The text of a file that is about to be edited and written back. Decoding other encodings as UTF-8 turns their
 * characters into U+FFFD, and writing that back would destroy them all over the file.
 */
export function decodeForEdit(bytes: Uint8Array, path: string): string {
	if (isUtf8(bytes)) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
	throw new Error(
		`Could not edit file: ${path}. The file is not UTF-8 text, and an edit would destroy the characters that cannot be read. ` +
			"Convert it to UTF-8 first, or change it with a command that keeps its encoding.",
	);
}

/** A replacement found in the text with every line ending read as LF. */
export interface OriginalReplacement {
	readonly matchIndex: number;
	readonly matchLength: number;
	readonly newText: string;
}

/**
 * Makes replacements, which must be sorted and must not overlap, in the text as it is on disk. Line endings outside
 * them stay as they are. New lines end like the line the replacement starts on.
 */
export function replaceInOriginal(original: string, replacements: readonly OriginalReplacement[]): string {
	// Both positions name the same place. Only a CRLF, one character in the normalized text, moves them apart.
	let position = 0;
	let normalizedPosition = 0;
	let nextCrlf = original.indexOf("\r\n");
	const advanceTo = (target: number): number => {
		while (nextCrlf !== -1 && normalizedPosition + nextCrlf - position < target) {
			normalizedPosition += nextCrlf - position + 1;
			position = nextCrlf + 2;
			nextCrlf = original.indexOf("\r\n", position);
		}
		position += target - normalizedPosition;
		normalizedPosition = target;
		return position;
	};

	let result = "";
	let copied = 0;
	for (const { matchIndex, matchLength, newText } of replacements) {
		const start = advanceTo(matchIndex);
		result += original.slice(copied, start) + newText.replaceAll("\n", lineEndingAt(original, start));
		copied = advanceTo(matchIndex + matchLength);
	}
	return result + original.slice(copied);
}

/** The one replacement that turns `before` into `after`, as short as it can be. */
export function replacementBetween(before: string, after: string): OriginalReplacement {
	const shorter = Math.min(before.length, after.length);
	let start = 0;
	while (start < shorter && before[start] === after[start]) start++;
	let kept = 0;
	while (kept < shorter - start && before[before.length - 1 - kept] === after[after.length - 1 - kept]) kept++;
	return {
		matchIndex: start,
		matchLength: before.length - kept - start,
		newText: after.slice(start, after.length - kept),
	};
}

/** Ending of the line `offset` is on. The last line has none and takes the one before it. */
function lineEndingAt(text: string, offset: number): "\r\n" | "\n" {
	let lineFeed = text.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = text.lastIndexOf("\n", offset);
	return lineFeed > 0 && text[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}
