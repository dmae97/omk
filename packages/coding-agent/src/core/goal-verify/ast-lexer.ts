export type SourceLanguage = "js-ts" | "python" | "rust" | "go";

export interface CodeToken {
	readonly kind: "ident" | "punct" | "string" | "number";
	readonly value: string;
	readonly line: number;
}

const JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PY_EXT_RE = /\.py$/i;
const RUST_EXT_RE = /\.rs$/i;
const GO_EXT_RE = /\.go$/i;

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
	"return",
	"case",
	"throw",
	"in",
	"of",
	"typeof",
	"void",
	"delete",
	"await",
	"yield",
	"new",
	"else",
	"do",
]);

const REGEX_PRECEDING_PUNCT: ReadonlySet<string> = new Set([
	"(",
	"[",
	"{",
	",",
	";",
	":",
	"=",
	"?",
	"!",
	"&",
	"|",
	"^",
	"+",
	"-",
	"*",
	"%",
	"~",
	"<",
	">",
]);

export function detectSourceLanguage(filePath: string): SourceLanguage | undefined {
	if (JS_TS_EXT_RE.test(filePath)) return "js-ts";
	if (PY_EXT_RE.test(filePath)) return "python";
	if (RUST_EXT_RE.test(filePath)) return "rust";
	if (GO_EXT_RE.test(filePath)) return "go";
	return undefined;
}

function isIdentStart(ch: string): boolean {
	return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
	return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function canStartJsRegex(prev: CodeToken | undefined): boolean {
	if (!prev) return true;
	if (prev.kind === "punct") return REGEX_PRECEDING_PUNCT.has(prev.value);
	if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
	return false;
}

/**
 * Zero-dependency lexical tokenizer for JS/TS, Python, Rust, and Go.
 * Skips comments, string/template literals (including escaped backticks), JS/TS regex literals,
 * and Rust lifetime ticks while preserving accurate 1-based line numbers.
 */
export function tokenizeSource(source: string, language: SourceLanguage): CodeToken[] {
	const tokens: CodeToken[] = [];
	const len = source.length;
	let i = 0;
	let line = 1;

	while (i < len) {
		const ch = source[i];
		const next = source[i + 1] ?? "";

		if (ch === "\n") {
			line += 1;
			i += 1;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			i += 1;
			continue;
		}

		if (language === "python" && ch === "#") {
			while (i < len && source[i] !== "\n") i += 1;
			continue;
		}
		if (language !== "python" && ch === "/" && next === "/") {
			while (i < len && source[i] !== "\n") i += 1;
			continue;
		}
		if (language !== "python" && ch === "/" && next === "*") {
			i += 2;
			while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
				if (source[i] === "\n") line += 1;
				i += 1;
			}
			i += 2;
			continue;
		}

		// JS/TS regex literal (`/pattern/flags`).
		if (language === "js-ts" && ch === "/" && next !== "/" && next !== "*" && canStartJsRegex(tokens.at(-1))) {
			const startLine = line;
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < len && source[j] !== "\n") {
				if (source[j] === "\\" && j + 1 < len) {
					j += 2;
					continue;
				}
				if (source[j] === "[") inClass = true;
				else if (source[j] === "]") inClass = false;
				else if (source[j] === "/" && !inClass) {
					closed = true;
					j += 1;
					while (j < len && /[a-z]/i.test(source[j])) j += 1;
					break;
				}
				j += 1;
			}
			if (closed) {
				tokens.push({ kind: "string", value: source.slice(i, j), line: startLine });
				i = j;
				continue;
			}
		}

		// Python triple-quoted strings.
		if (
			language === "python" &&
			((ch === '"' && source.slice(i, i + 3) === '"""') || (ch === "'" && source.slice(i, i + 3) === "'''"))
		) {
			const quote = source.slice(i, i + 3);
			const startLine = line;
			let buf = "";
			i += 3;
			while (i < len && source.slice(i, i + 3) !== quote) {
				if (source[i] === "\\" && i + 1 < len) {
					buf += source[i + 1];
					if (source[i + 1] === "\n") line += 1;
					i += 2;
					continue;
				}
				if (source[i] === "\n") line += 1;
				buf += source[i];
				i += 1;
			}
			i += 3;
			tokens.push({ kind: "string", value: buf, line: startLine });
			continue;
		}

		// Rust lifetimes (`'a`, `'static`, `'_`) vs char literals (`'x'`, `'\n'`).
		if (language === "rust" && ch === "'") {
			if (next === "\\") {
				const startLine = line;
				i += 2;
				while (i < len && source[i] !== "'" && source[i] !== "\n") i += 1;
				if (source[i] === "'") i += 1;
				tokens.push({ kind: "string", value: "", line: startLine });
				continue;
			}
			if (source[i + 2] === "'") {
				tokens.push({ kind: "string", value: next, line });
				i += 3;
				continue;
			}
			if (isIdentStart(next)) {
				const start = i;
				i += 2;
				while (i < len && isIdentPart(source[i])) i += 1;
				tokens.push({ kind: "ident", value: source.slice(start, i), line });
				continue;
			}
		}

		// Single/double/backtick strings (with escape handling in templates too).
		if (ch === '"' || ch === "'" || (ch === "`" && (language === "js-ts" || language === "go"))) {
			const quote = ch;
			const startLine = line;
			let buf = "";
			i += 1;
			while (i < len && source[i] !== quote) {
				if (source[i] === "\\" && !(language === "go" && quote === "`") && i + 1 < len) {
					buf += source[i + 1];
					if (source[i + 1] === "\n") line += 1;
					i += 2;
					continue;
				}
				if (source[i] === "\n") line += 1;
				buf += source[i];
				i += 1;
			}
			i += 1;
			tokens.push({ kind: "string", value: buf, line: startLine });
			continue;
		}

		if (isIdentStart(ch)) {
			const start = i;
			i += 1;
			while (i < len && isIdentPart(source[i])) i += 1;
			tokens.push({ kind: "ident", value: source.slice(start, i), line });
			continue;
		}

		if (ch >= "0" && ch <= "9") {
			const start = i;
			i += 1;
			while (i < len && ((source[i] >= "0" && source[i] <= "9") || source[i] === "_" || source[i] === ".")) i += 1;
			tokens.push({ kind: "number", value: source.slice(start, i), line });
			continue;
		}

		if ((ch === ":" && next === ":") || (ch === "#" && next === "[")) {
			tokens.push({ kind: "punct", value: `${ch}${next}`, line });
			i += 2;
			continue;
		}

		tokens.push({ kind: "punct", value: ch, line });
		i += 1;
	}

	return tokens;
}
