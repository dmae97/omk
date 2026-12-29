import { type SourceLanguage, tokenizeSource } from "./ast-lexer.ts";

/** Extract static import/module specifiers outside strings and comments across JS/TS, Python, Rust, and Go. */
export function extractImportSpecifiers(source: string, language: SourceLanguage): string[] {
	const tokens = tokenizeSource(source, language);
	const imports = new Set<string>();
	for (let i = 0; i < tokens.length; i += 1) {
		const tok = tokens[i];
		if (language === "js-ts") {
			if (tok.kind === "ident" && (tok.value === "from" || tok.value === "import")) {
				const next = tokens[i + 1];
				if (next?.kind === "string" && next.value.trim().length > 0) imports.add(next.value.trim());
				else if (
					tok.value === "import" &&
					next?.value === "(" &&
					tokens[i + 2]?.kind === "string" &&
					tokens[i + 2].value.trim().length > 0
				) {
					imports.add(tokens[i + 2].value.trim());
				}
			} else if (
				tok.kind === "ident" &&
				tok.value === "require" &&
				tokens[i + 1]?.value === "(" &&
				tokens[i + 2]?.kind === "string"
			) {
				imports.add(tokens[i + 2].value.trim());
			}
		} else if (language === "python") {
			if (tok.kind === "ident" && (tok.value === "from" || tok.value === "import")) {
				let cursor = i + 1;
				const parts: string[] = [];
				while (
					cursor < tokens.length &&
					((tokens[cursor].kind === "ident" &&
						tokens[cursor].value !== "import" &&
						tokens[cursor].value !== "as") ||
						tokens[cursor].value === ".")
				) {
					parts.push(tokens[cursor].value);
					cursor += 1;
				}
				if (parts.length > 0) imports.add(parts.join(""));
				if (tok.value === "from" && tokens[cursor]?.value === "import") i = cursor;
			}
		} else if (language === "rust") {
			if (tok.kind === "ident" && (tok.value === "mod" || tok.value === "use")) {
				let cursor = i + 1;
				const parts: string[] = [];
				while (
					cursor < tokens.length &&
					((tokens[cursor].kind === "ident" && tokens[cursor].value !== "as") || tokens[cursor].value === "::")
				) {
					parts.push(tokens[cursor].value);
					cursor += 1;
				}
				const prefix = parts.join("");
				if (tok.value === "use" && tokens[cursor]?.value === "{" && prefix.endsWith("::")) {
					cursor += 1;
					while (cursor < tokens.length && tokens[cursor].value !== "}") {
						if (tokens[cursor].kind === "ident" && tokens[cursor].value !== "as") {
							imports.add(`${prefix}${tokens[cursor].value}`);
						}
						if (tokens[cursor].value === "as") cursor += 1;
						cursor += 1;
					}
				} else if (prefix.length > 0) {
					imports.add(prefix);
				}
			}
		} else if (language === "go" && tok.kind === "ident" && tok.value === "import") {
			if (tokens[i + 1]?.kind === "string") {
				imports.add(tokens[i + 1].value.trim());
			} else if (tokens[i + 1]?.value === "(") {
				let cursor = i + 2;
				while (cursor < tokens.length && tokens[cursor].value !== ")") {
					if (tokens[cursor].kind === "string" && tokens[cursor].value.trim().length > 0) {
						imports.add(tokens[cursor].value.trim());
					}
					cursor += 1;
				}
			}
		}
	}
	return [...imports];
}
