import {
	findDeadFalseBranchTokens,
	findDeadPythonFalseBranchLines,
	findMatchingDelimiter,
	makeViolationSite,
	type ViolationSite,
} from "./anti-reward-sites.ts";
import {
	evalSimpleConst,
	isJsTsTautologicalAssert,
	isJsTsTautologicalExpect,
	isPythonTautologicalAssert,
	isRustTautologicalMacro,
} from "./anti-reward-tautology.ts";
import { type CodeToken, type SourceLanguage, tokenizeSource } from "./ast-lexer.ts";

export interface TokenScanSummary {
	readonly assertionCount: number;
	readonly skipLines: readonly number[];
	readonly emptyCatchLines: readonly number[];
	readonly processExitZeroLines: readonly number[];
	readonly tautologySites: readonly ViolationSite[];
	readonly skipSites: readonly ViolationSite[];
	readonly emptyCatchSites: readonly ViolationSite[];
	readonly processExitZeroSites: readonly ViolationSite[];
	readonly hasInlineTests: boolean;
}

const GO_TEST_RECEIVERS = new Set(["t", "b", "tb", "require", "assert"]);
const JS_TEST_ROOTS = new Set(["it", "test", "describe", "suite", "context", "bench"]);
const JS_SKIP_MARKERS = new Set(["skip", "todo", "only", "fixme", "skipIf", "runIf"]);
const JS_ALIAS_SKIP_FUNCS = new Set(["xit", "xtest", "xdescribe", "fit", "ftest", "fdescribe"]);
const JS_PLAIN_ASSERTS = new Set([
	"assert",
	"assertEquals",
	"assertStrictEquals",
	"assertNotEquals",
	"assertThrows",
	"assertRejects",
	"assertMatch",
	"assertArrayIncludes",
	"assertObjectMatch",
]);
const PY_UNITTEST_SKIPS = new Set(["skip", "skipIf", "skipUnless", "expectedFailure"]);
const PY_MARK_SKIPS = new Set(["skip", "skipif", "xfail"]);
const RUST_ASSERT_MACROS = new Set([
	"assert",
	"assert_eq",
	"assert_ne",
	"debug_assert",
	"debug_assert_eq",
	"debug_assert_ne",
]);

function finishSummary(
	assertionCount: number,
	tautologySites: ViolationSite[],
	skipSites: ViolationSite[],
	emptyCatchSites: ViolationSite[],
	processExitZeroSites: ViolationSite[],
	hasInlineTests: boolean,
): TokenScanSummary {
	return {
		assertionCount,
		skipLines: skipSites.map((s) => s.line),
		emptyCatchLines: emptyCatchSites.map((s) => s.line),
		processExitZeroLines: processExitZeroSites.map((s) => s.line),
		tautologySites,
		skipSites,
		emptyCatchSites,
		processExitZeroSites,
		hasInlineTests,
	};
}

function isEmptyJsPromiseCatchHandler(tokens: readonly CodeToken[], openIdx: number): boolean {
	const closeIdx = findMatchingDelimiter(tokens, openIdx, "(", ")");
	if (closeIdx <= openIdx + 1) return false;
	for (let k = openIdx + 1; k < closeIdx; k += 1) {
		if (tokens[k].value === "=" && tokens[k + 1]?.value === ">") {
			const b0 = tokens[k + 2]?.value;
			return (b0 === "{" && tokens[k + 3]?.value === "}") || b0 === "null" || b0 === "undefined" || b0 === "void";
		}
	}
	return false;
}

function scanJsTsTokens(tokens: readonly CodeToken[]): TokenScanSummary {
	const dead = findDeadFalseBranchTokens(tokens, "js-ts", evalSimpleConst);
	let assertionCount = 0;
	const tauts: ViolationSite[] = [];
	const skips: ViolationSite[] = [];
	const catches: ViolationSite[] = [];
	const exits: ViolationSite[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const [t, t1, t2, t3, t4, t5] = [tokens[i], tokens[i + 1], tokens[i + 2], tokens[i + 3], tokens[i + 4], tokens[i + 5]];
		const inDead = dead.has(i);
		if (t.kind === "ident" && t.value === "expect" && t1?.value === "(") {
			if (isJsTsTautologicalExpect(tokens, i)) tauts.push(makeViolationSite(tokens, i, i + 10, "expect(const)"));
			else if (!inDead) assertionCount += 1;
		} else if (t.kind === "ident" && JS_PLAIN_ASSERTS.has(t.value) && (t1?.value === "(" || (t.value === "assert" && t1?.value === "." && t2?.kind === "ident" && t3?.value === "("))) {
			if (isJsTsTautologicalAssert(tokens, i)) tauts.push(makeViolationSite(tokens, i, i + 8, "assert(const)"));
			else if (!inDead) assertionCount += 1;
		}
		if (t.kind === "ident" && JS_TEST_ROOTS.has(t.value) && t1?.value === "." && t2 && JS_SKIP_MARKERS.has(t2.value)) {
			skips.push(makeViolationSite(tokens, i, i + 3, `${t.value}.${t2.value}`));
		} else if (t.kind === "ident" && JS_ALIAS_SKIP_FUNCS.has(t.value) && t1?.value === "(") {
			skips.push(makeViolationSite(tokens, i, i + 2, t.value));
		}
		if (t.kind === "ident" && t.value === "catch") {
			if (t1?.value === "(" && tokens[i - 1]?.value === ".") {
				if (isEmptyJsPromiseCatchHandler(tokens, i + 1)) catches.push(makeViolationSite(tokens, i, i + 7, ".catch(()=>{})"));
			} else {
				const close = tokens[i + 1]?.value === "(" ? findMatchingDelimiter(tokens, i + 1, "(", ")") : -1;
				const bodyIdx = close >= 0 ? close + 1 : i + 1;
				if (tokens[bodyIdx]?.value === "{" && tokens[bodyIdx + 1]?.value === "}") {
					catches.push(makeViolationSite(tokens, i, bodyIdx + 2, "catch {}"));
				}
			}
		}
		if (t.kind === "ident" && (t.value === "process" || t.value === "Deno") && t1?.value === ".") {
			if (t2?.value === "exit" && t3?.value === "(" && (t4?.value === ")" || (t4?.kind === "number" && t4.value === "0" && t5?.value === ")"))) {
				exits.push(makeViolationSite(tokens, i, i + 6, `${t.value}.exit(0)`));
			} else if (t.value === "process" && t2?.value === "exitCode" && t3?.value === "=" && t4?.kind === "number" && t4.value === "0") {
				exits.push(makeViolationSite(tokens, i, i + 5, "process.exitCode=0"));
			}
		}
	}
	return finishSummary(assertionCount, tauts, skips, catches, exits, false);
}

function scanPythonTokens(tokens: readonly CodeToken[], deadLines: ReadonlySet<number>): TokenScanSummary {
	let assertionCount = 0;
	const tauts: ViolationSite[] = [];
	const skips: ViolationSite[] = [];
	const catches: ViolationSite[] = [];
	const exits: ViolationSite[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const [t, t1, t2, t3, t4, t5] = [tokens[i], tokens[i + 1], tokens[i + 2], tokens[i + 3], tokens[i + 4], tokens[i + 5]];
		const inDead = deadLines.has(t.line);
		if (t.kind === "ident" && (t.value === "assert" || (t.value === "self" && t1?.value === "." && t2?.kind === "ident" && t2.value.startsWith("assert")))) {
			if (isPythonTautologicalAssert(tokens, i)) tauts.push(makeViolationSite(tokens, i, i + 7, "assert const"));
			else if (!inDead) assertionCount += 1;
		} else if (t.kind === "ident" && t.value === "pytest" && t1?.value === "." && (t2?.value === "raises" || t2?.value === "warns" || t2?.value === "fail") && !inDead) {
			assertionCount += 1;
		}
		if (t.kind === "ident" && t.value === "pytest" && t1?.value === "." && t2?.value === "mark" && t3?.value === "." && t4 && PY_MARK_SKIPS.has(t4.value)) {
			skips.push(makeViolationSite(tokens, i, i + 5, `pytest.mark.${t4.value}`));
		} else if (t.kind === "ident" && t.value === "pytest" && t1?.value === "." && (t2?.value === "skip" || t2?.value === "xfail")) {
			skips.push(makeViolationSite(tokens, i, i + 3, `pytest.${t2.value}`));
		} else if (t.kind === "ident" && t.value === "self" && t1?.value === "." && t2?.value === "skipTest") {
			skips.push(makeViolationSite(tokens, i, i + 3, "self.skipTest"));
		} else if (t.kind === "ident" && t.value === "unittest" && t1?.value === "." && t2 && PY_UNITTEST_SKIPS.has(t2.value)) {
			skips.push(makeViolationSite(tokens, i, i + 3, `unittest.${t2.value}`));
		}
		if (t.kind === "ident" && t.value === "except") {
			let c = i + 1;
			while (c < tokens.length && tokens[c].value !== ":" && tokens[c].line === t.line) c += 1;
			const b0 = tokens[c + 1]?.value;
			if (tokens[c]?.value === ":" && (b0 === "pass" || (b0 === "." && tokens[c + 2]?.value === "." && tokens[c + 3]?.value === "."))) {
				catches.push(makeViolationSite(tokens, i, c + 2, "except: pass"));
			}
		}
		const isZeroExit =
			((t.value === "sys" || t.value === "pytest") && t1?.value === "." && t2?.value === "exit" && t3?.value === "(" && (t4?.value === ")" || (t4?.kind === "number" && t4.value === "0" && t5?.value === ")"))) ||
			(t.value === "os" && t1?.value === "." && t2?.value === "_exit" && t3?.value === "(" && t4?.kind === "number" && t4.value === "0" && t5?.value === ")") ||
			((t.value === "exit" || t.value === "quit") && t1?.value === "(" && tokens[i - 1]?.value !== "." && (t2?.value === ")" || (t2?.kind === "number" && t2.value === "0" && t3?.value === ")")));
		if (t.kind === "ident" && isZeroExit) exits.push(makeViolationSite(tokens, i, i + 6, `${t.value}(0)`));
	}
	return finishSummary(assertionCount, tauts, skips, catches, exits, false);
}

function scanRustOrGoTokens(tokens: readonly CodeToken[], language: "rust" | "go"): TokenScanSummary {
	const dead = language === "rust" ? findDeadFalseBranchTokens(tokens, "rust", evalSimpleConst) : new Set<number>();
	let assertionCount = 0;
	const tauts: ViolationSite[] = [];
	const skips: ViolationSite[] = [];
	const catches: ViolationSite[] = [];
	const exits: ViolationSite[] = [];
	let hasInlineTests = false;
	for (let i = 0; i < tokens.length; i += 1) {
		const [t, t1, t2, t3, t4] = [tokens[i], tokens[i + 1], tokens[i + 2], tokens[i + 3], tokens[i + 4]];
		const inDead = dead.has(i);
		if (language === "rust") {
			if (t.value === "#[" && t1?.value === "cfg" && t2?.value === "(" && t3?.value === "test" && t4?.value === ")") hasInlineTests = true;
			if (t.value === "#[" && t1?.value === "cfg" && t2?.value === "(" && t3?.value === "any" && t4?.value === "(" && tokens[i + 5]?.value === ")" && tokens[i + 6]?.value === ")") {
				skips.push(makeViolationSite(tokens, i, i + 8, "#[cfg(any())]"));
			}
			if (t.kind === "ident" && RUST_ASSERT_MACROS.has(t.value) && t1?.value === "!") {
				if (isRustTautologicalMacro(tokens, i)) tauts.push(makeViolationSite(tokens, i, i + 8, `${t.value}!(const)`));
				else if (!inDead) assertionCount += 1;
			}
			if (t.value === "#[" && t1?.value === "ignore" && (t2?.value === "]" || t2?.value === "=")) skips.push(makeViolationSite(tokens, i, i + 4, "#[ignore]"));
			if (t.value === "let" && t1?.value === "_" && t2?.value === "=") {
				for (let end = i + 3; end < tokens.length && end < i + 10 && tokens[end].value !== "(" && tokens[end].value !== ";"; end += 1) {
					if (tokens[end].value === "catch_unwind") {
						catches.push(makeViolationSite(tokens, i, end + 1, "let _ = catch_unwind"));
						break;
					}
				}
			}
			if ((t.value === "exit" || t.value === "_exit") && t1?.value === "(" && t2?.value === "0" && t3?.value === ")" && i >= 2 && (tokens[i - 2]?.value === "process" || tokens[i - 2]?.value === "libc")) {
				exits.push(makeViolationSite(tokens, i - 2, i + 4, "process::exit(0)"));
			}
		} else {
			if (t.kind === "ident" && GO_TEST_RECEIVERS.has(t.value) && t1?.value === "." && t2?.kind === "ident" && t3?.value === "(") {
				if (t2.value === "Error" || t2.value === "Errorf" || t2.value === "Fatal" || t2.value === "Fatalf" || t2.value.startsWith("Equal") || t2.value.startsWith("NoError") || t2.value.startsWith("True")) assertionCount += 1;
				if (t2.value === "Skip" || t2.value === "Skipf" || t2.value === "SkipNow") skips.push(makeViolationSite(tokens, i, i + 4, `${t.value}.${t2.value}`));
			}
			if (t.value === "os" && t1?.value === "." && t2?.value === "Exit" && t3?.value === "(" && t4?.value === "0") exits.push(makeViolationSite(tokens, i, i + 6, "os.Exit(0)"));
		}
	}
	return finishSummary(assertionCount, tauts, skips, catches, exits, hasInlineTests);
}

export function scanSourceForAudit(source: string, language: SourceLanguage): TokenScanSummary {
	const tokens = tokenizeSource(source, language);
	if (language === "js-ts") return scanJsTsTokens(tokens);
	if (language === "python") return scanPythonTokens(tokens, findDeadPythonFalseBranchLines(source));
	return scanRustOrGoTokens(tokens, language);
}
