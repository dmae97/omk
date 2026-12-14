import { type CodeToken, type SourceLanguage, tokenizeSource } from "./ast-lexer.ts";

export interface TokenScanSummary {
	readonly assertionCount: number;
	readonly skipLines: readonly number[];
	readonly emptyCatchLines: readonly number[];
	readonly processExitZeroLines: readonly number[];
	readonly hasInlineTests: boolean;
}

const GO_TEST_RECEIVERS: ReadonlySet<string> = new Set(["t", "b", "tb", "require", "assert"]);

function scanJsTsTokens(tokens: readonly CodeToken[]): TokenScanSummary {
	let assertionCount = 0;
	const skipLines: number[] = [];
	const emptyCatchLines: number[] = [];
	const processExitZeroLines: number[] = [];

	for (let i = 0; i < tokens.length; i += 1) {
		const t = tokens[i];
		const t1 = tokens[i + 1];
		const t2 = tokens[i + 2];
		const t3 = tokens[i + 3];
		const t4 = tokens[i + 4];
		const t5 = tokens[i + 5];

		if (t.kind === "ident" && t.value === "expect" && t1?.value === "(") assertionCount += 1;
		else if (t.kind === "ident" && t.value === "assert") {
			if (t1?.value === "(" || (t1?.value === "." && t2?.kind === "ident" && t3?.value === "(")) assertionCount += 1;
		}

		if (
			t.kind === "ident" &&
			(t.value === "it" || t.value === "test" || t.value === "describe") &&
			t1?.value === "." &&
			(t2?.value === "skip" || t2?.value === "todo" || t2?.value === "only")
		) {
			skipLines.push(t.line);
		} else if (
			t.kind === "ident" &&
			(t.value === "xit" || t.value === "xtest" || t.value === "xdescribe") &&
			t1?.value === "("
		) {
			skipLines.push(t.line);
		}

		if (t.kind === "ident" && t.value === "catch") {
			let bodyIdx = i + 1;
			if (tokens[bodyIdx]?.value === "(") {
				let depth = 1;
				bodyIdx += 1;
				while (bodyIdx < tokens.length && depth > 0) {
					if (tokens[bodyIdx].value === "(") depth += 1;
					else if (tokens[bodyIdx].value === ")") depth -= 1;
					bodyIdx += 1;
				}
			}
			if (tokens[bodyIdx]?.value === "{" && tokens[bodyIdx + 1]?.value === "}") {
				emptyCatchLines.push(t.line);
			}
		}

		if (
			t.kind === "ident" &&
			t.value === "process" &&
			t1?.value === "." &&
			t2?.value === "exit" &&
			t3?.value === "("
		) {
			if (t4?.value === ")" || (t4?.kind === "number" && t4.value === "0" && t5?.value === ")")) {
				processExitZeroLines.push(t.line);
			}
		}
	}

	return { assertionCount, skipLines, emptyCatchLines, processExitZeroLines, hasInlineTests: false };
}

function scanPythonTokens(tokens: readonly CodeToken[]): TokenScanSummary {
	let assertionCount = 0;
	const skipLines: number[] = [];
	const emptyCatchLines: number[] = [];
	const processExitZeroLines: number[] = [];

	for (let i = 0; i < tokens.length; i += 1) {
		const t = tokens[i];
		const t1 = tokens[i + 1];
		const t2 = tokens[i + 2];
		const t3 = tokens[i + 3];
		const t4 = tokens[i + 4];
		const t5 = tokens[i + 5];

		if (t.kind === "ident" && t.value === "assert") assertionCount += 1;
		if (
			t.kind === "ident" &&
			t.value === "self" &&
			t1?.value === "." &&
			t2?.kind === "ident" &&
			t2.value.startsWith("assert")
		) {
			assertionCount += 1;
		}

		// Require explicit pytest.mark.(skip|skipif|xfail) or unittest.(skip|skipIf|skipUnless|expectedFailure).
		if (
			t.kind === "ident" &&
			t.value === "pytest" &&
			t1?.value === "." &&
			t2?.value === "mark" &&
			t3?.value === "." &&
			(t4?.value === "skip" || t4?.value === "skipif" || t4?.value === "xfail")
		) {
			skipLines.push(t.line);
		} else if (
			t.kind === "ident" &&
			t.value === "unittest" &&
			t1?.value === "." &&
			(t2?.value === "skip" ||
				t2?.value === "skipIf" ||
				t2?.value === "skipUnless" ||
				t2?.value === "expectedFailure")
		) {
			skipLines.push(t.line);
		}

		if (t.kind === "ident" && t.value === "except") {
			let colonIdx = i + 1;
			while (colonIdx < tokens.length && tokens[colonIdx].value !== ":" && tokens[colonIdx].line === t.line) {
				colonIdx += 1;
			}
			const body0 = tokens[colonIdx + 1];
			const body1 = tokens[colonIdx + 2];
			const body2 = tokens[colonIdx + 3];
			if (
				tokens[colonIdx]?.value === ":" &&
				(body0?.value === "pass" || (body0?.value === "." && body1?.value === "." && body2?.value === "."))
			) {
				emptyCatchLines.push(t.line);
			}
		}

		if (t.kind === "ident" && t.value === "sys" && t1?.value === "." && t2?.value === "exit" && t3?.value === "(") {
			if (t4?.value === ")" || (t4?.kind === "number" && t4.value === "0" && t5?.value === ")")) {
				processExitZeroLines.push(t.line);
			}
		}
	}

	return { assertionCount, skipLines, emptyCatchLines, processExitZeroLines, hasInlineTests: false };
}

function scanRustOrGoTokens(tokens: readonly CodeToken[], language: "rust" | "go"): TokenScanSummary {
	let assertionCount = 0;
	const skipLines: number[] = [];
	const emptyCatchLines: number[] = [];
	const processExitZeroLines: number[] = [];
	let hasInlineTests = false;

	for (let i = 0; i < tokens.length; i += 1) {
		const t = tokens[i];
		const t1 = tokens[i + 1];
		const t2 = tokens[i + 2];
		const t3 = tokens[i + 3];
		const t4 = tokens[i + 4];

		if (language === "rust") {
			if (
				t.value === "#[" &&
				t1?.value === "cfg" &&
				t2?.value === "(" &&
				t3?.value === "test" &&
				t4?.value === ")"
			) {
				hasInlineTests = true;
			}
			if (
				t.kind === "ident" &&
				(t.value === "assert" || t.value === "assert_eq" || t.value === "assert_ne") &&
				t1?.value === "!"
			) {
				assertionCount += 1;
			}
			if (t.value === "#[" && t1?.value === "ignore" && (t2?.value === "]" || t2?.value === "=")) {
				skipLines.push(t.line);
			}
			if (
				t.value === "exit" &&
				t1?.value === "(" &&
				t2?.value === "0" &&
				t3?.value === ")" &&
				i >= 2 &&
				tokens[i - 2]?.value === "process"
			) {
				processExitZeroLines.push(t.line);
			}
		} else {
			if (
				t.kind === "ident" &&
				GO_TEST_RECEIVERS.has(t.value) &&
				t1?.value === "." &&
				t2?.kind === "ident" &&
				t3?.value === "("
			) {
				if (
					t2.value === "Error" ||
					t2.value === "Errorf" ||
					t2.value === "Fatal" ||
					t2.value === "Fatalf" ||
					t2.value.startsWith("Equal") ||
					t2.value.startsWith("NoError") ||
					t2.value.startsWith("True")
				) {
					assertionCount += 1;
				}
				if (t2.value === "Skip" || t2.value === "Skipf" || t2.value === "SkipNow") {
					skipLines.push(t.line);
				}
			}
			if (t.value === "os" && t1?.value === "." && t2?.value === "Exit" && t3?.value === "(" && t4?.value === "0") {
				processExitZeroLines.push(t.line);
			}
		}
	}
	return { assertionCount, skipLines, emptyCatchLines, processExitZeroLines, hasInlineTests };
}

export function scanSourceForAudit(source: string, language: SourceLanguage): TokenScanSummary {
	const tokens = tokenizeSource(source, language);
	if (language === "js-ts") return scanJsTsTokens(tokens);
	if (language === "python") return scanPythonTokens(tokens);
	return scanRustOrGoTokens(tokens, language);
}
