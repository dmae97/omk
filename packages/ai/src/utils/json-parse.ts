import { parse as partialParse } from "partial-json";

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);

function isControlCharacter(char: string): boolean {
	const codePoint = char.codePointAt(0);
	return codePoint !== undefined && codePoint >= 0x00 && codePoint <= 0x1f;
}

function escapeControlCharacter(char: string): string {
	switch (char) {
		case "\b":
			return "\\b";
		case "\f":
			return "\\f";
		case "\n":
			return "\\n";
		case "\r":
			return "\\r";
		case "\t":
			return "\\t";
		default:
			return `\\u${char.codePointAt(0)?.toString(16).padStart(4, "0") ?? "0000"}`;
	}
}

/**
 * Repairs malformed JSON string literals by:
 * - escaping raw control characters inside strings
 * - doubling backslashes before invalid escape characters
 */
export function repairJson(json: string): string {
	let repaired = "";
	let inString = false;

	for (let index = 0; index < json.length; index++) {
		const char = json[index];

		if (!inString) {
			repaired += char;
			if (char === '"') {
				inString = true;
			}
			continue;
		}

		if (char === '"') {
			repaired += char;
			inString = false;
			continue;
		}

		if (char === "\\") {
			const nextChar = json[index + 1];
			if (nextChar === undefined) {
				repaired += "\\\\";
				continue;
			}

			if (nextChar === "u") {
				const unicodeDigits = json.slice(index + 2, index + 6);
				if (/^[0-9a-fA-F]{4}$/.test(unicodeDigits)) {
					repaired += `\\u${unicodeDigits}`;
					index += 5;
					continue;
				}
			}

			if (VALID_JSON_ESCAPES.has(nextChar)) {
				repaired += `\\${nextChar}`;
				index += 1;
				continue;
			}

			repaired += "\\\\";
			continue;
		}

		repaired += isControlCharacter(char) ? escapeControlCharacter(char) : char;
	}

	return repaired;
}

export function parseJsonWithRepair<T>(json: string): T {
	try {
		return JSON.parse(json) as T;
	} catch (error) {
		const repairedJson = repairJson(json);
		if (repairedJson !== json) {
			return JSON.parse(repairedJson) as T;
		}
		throw error;
	}
}

// The next token: a string (group 1 is its closing quote, empty when cut off), punctuation, or a run of anything else.
const JSON_TOKEN = /[ \t\n\r]*(?:"[^"\\]*(?:\\[\s\S][^"\\]*)*("?)|([{}[\]:,])|[^"{}[\]:, \t\n\r]+)/y;
const CUT_UNICODE_ESCAPE = /^u[0-9a-fA-F]{0,3}$/;

/** Closes a string cut at `end` and its open containers, then parses natively. */
function closeCutString(json: string, end: number, closers: string[]): unknown {
	let cut = end;
	const tail = json.slice(Math.max(0, end - 5), end);
	const slash = tail.lastIndexOf("\\");
	// Only an escape at the very end is half-written; one that a cut-off backslash follows is broken, so parsing must fail.
	if (end === json.length && slash >= 0 && CUT_UNICODE_ESCAPE.test(tail.slice(slash + 1))) {
		// Drop the half-written \u escape, unless its backslash is itself escaped.
		const escapeAt = end - tail.length + slash;
		let start = escapeAt;
		while (json[start - 1] === "\\") start--;
		if ((escapeAt - start) % 2 === 0) cut = escapeAt;
	}
	return JSON.parse(`${json.slice(0, cut)}"${closers.reverse().join("")}`);
}

/**
 * The partial parser's result for JSON cut off inside a string value, the usual state while a long tool argument
 * streams in, found with native scans instead of per-character code. `undefined` for any other input, or where the
 * result could differ, so the general path handles it. One difference is kept: the partial parser drops all that
 * follows an empty array written as `[ ]`.
 */
function parseCutString(json: string): unknown {
	const closers: string[] = [];
	let keyNext = false;
	JSON_TOKEN.lastIndex = 0;
	try {
		for (let token = JSON_TOKEN.exec(json); token; token = JSON_TOKEN.exec(json)) {
			const [text, closingQuote, punctuation] = token;
			if (punctuation === "{") {
				closers.push("}");
				keyNext = true;
			} else if (punctuation === "[") {
				closers.push("]");
				keyNext = false;
			} else if (punctuation === "}" || punctuation === "]") {
				closers.pop();
				keyNext = false;
			} else if (punctuation === ",") {
				keyNext = closers.at(-1) === "}";
			} else if (punctuation === ":") {
				keyNext = false;
			} else if (closingQuote === "") {
				return keyNext ? undefined : closeCutString(json, JSON_TOKEN.lastIndex, closers);
			} else if (keyNext && (text.includes("\\") || text.includes("__proto__"))) {
				// The partial parser assigns "__proto__" as the prototype; an escaped key could spell it.
				return undefined;
			}
		}
	} catch {
		// Invalid JSON, or a string too large for the regex engine.
	}
	return undefined;
}

/**
 * Attempts to parse potentially incomplete JSON during streaming.
 * Always returns a valid object, even if the JSON is incomplete.
 *
 * @param partialJson The partial JSON string from streaming
 * @returns Parsed object or empty object if parsing fails
 */
export function parseStreamingJson<T = Record<string, unknown>>(partialJson: string | undefined): T {
	const trimmed = partialJson?.trim();
	if (!partialJson || !trimmed) {
		return {} as T;
	}

	const cutString = parseCutString(trimmed);
	if (cutString !== undefined) return cutString as T;

	try {
		return parseJsonWithRepair<T>(partialJson);
	} catch {
		try {
			const result = partialParse(partialJson);
			return (result ?? {}) as T;
		} catch {
			try {
				const result = partialParse(repairJson(partialJson));
				return (result ?? {}) as T;
			} catch {
				return {} as T;
			}
		}
	}
}
