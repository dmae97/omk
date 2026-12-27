import { scanPythonTokens, scanRustOrGoTokens } from "./anti-reward-lang-scanners.ts";
import {
	findDeadFalseBranchTokens,
	findDeadPythonFalseBranchLines,
	findMatchingDelimiter,
	finishScanSummary,
	makeViolationSite,
	type TokenScanSummary,
	type ViolationSite,
} from "./anti-reward-sites.ts";
import { evalSimpleConst, isJsTsTautologicalAssert, isJsTsTautologicalExpect } from "./anti-reward-tautology.ts";
import { type CodeToken, type SourceLanguage, tokenizeSource } from "./ast-lexer.ts";

export type { TokenScanSummary } from "./anti-reward-sites.ts";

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
		const [t, t1, t2, t3, t4, t5] = [
			tokens[i],
			tokens[i + 1],
			tokens[i + 2],
			tokens[i + 3],
			tokens[i + 4],
			tokens[i + 5],
		];
		const inDead = dead.has(i);
		if (t.kind === "ident" && t.value === "expect" && t1?.value === "(") {
			if (isJsTsTautologicalExpect(tokens, i)) tauts.push(makeViolationSite(tokens, i, i + 10, "expect(const)"));
			else if (!inDead) assertionCount += 1;
		} else if (
			t.kind === "ident" &&
			JS_PLAIN_ASSERTS.has(t.value) &&
			(t1?.value === "(" || (t.value === "assert" && t1?.value === "." && t2?.kind === "ident" && t3?.value === "("))
		) {
			if (isJsTsTautologicalAssert(tokens, i)) tauts.push(makeViolationSite(tokens, i, i + 8, "assert(const)"));
			else if (!inDead) assertionCount += 1;
		}
		if (
			t.kind === "ident" &&
			JS_TEST_ROOTS.has(t.value) &&
			t1?.value === "." &&
			t2 &&
			JS_SKIP_MARKERS.has(t2.value)
		) {
			skips.push(makeViolationSite(tokens, i, i + 3, `${t.value}.${t2.value}`));
		} else if (t.kind === "ident" && JS_ALIAS_SKIP_FUNCS.has(t.value) && t1?.value === "(") {
			skips.push(makeViolationSite(tokens, i, i + 2, t.value));
		}
		if (t.kind === "ident" && t.value === "catch") {
			if (t1?.value === "(" && tokens[i - 1]?.value === ".") {
				if (isEmptyJsPromiseCatchHandler(tokens, i + 1))
					catches.push(makeViolationSite(tokens, i, i + 7, ".catch(()=>{})"));
			} else {
				const close = tokens[i + 1]?.value === "(" ? findMatchingDelimiter(tokens, i + 1, "(", ")") : -1;
				const bodyIdx = close >= 0 ? close + 1 : i + 1;
				if (tokens[bodyIdx]?.value === "{" && tokens[bodyIdx + 1]?.value === "}") {
					catches.push(makeViolationSite(tokens, i, bodyIdx + 2, "catch {}"));
				}
			}
		}
		if (t.kind === "ident" && (t.value === "process" || t.value === "Deno") && t1?.value === ".") {
			if (
				t2?.value === "exit" &&
				t3?.value === "(" &&
				(t4?.value === ")" || (t4?.kind === "number" && t4.value === "0" && t5?.value === ")"))
			) {
				exits.push(makeViolationSite(tokens, i, i + 6, `${t.value}.exit(0)`));
			} else if (
				t.value === "process" &&
				t2?.value === "exitCode" &&
				t3?.value === "=" &&
				t4?.kind === "number" &&
				t4.value === "0"
			) {
				exits.push(makeViolationSite(tokens, i, i + 5, "process.exitCode=0"));
			}
		}
	}
	return finishScanSummary(assertionCount, tauts, skips, catches, exits, false);
}

export function scanSourceForAudit(source: string, language: SourceLanguage): TokenScanSummary {
	const tokens = tokenizeSource(source, language);
	if (language === "js-ts") return scanJsTsTokens(tokens);
	if (language === "python") return scanPythonTokens(tokens, findDeadPythonFalseBranchLines(source));
	return scanRustOrGoTokens(tokens, language);
}
