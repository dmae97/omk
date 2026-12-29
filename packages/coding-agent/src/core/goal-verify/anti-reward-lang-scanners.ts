import {
	findDeadFalseBranchTokens,
	finishScanSummary,
	makeViolationSite,
	type TokenScanSummary,
	type ViolationSite,
} from "./anti-reward-sites.ts";
import { evalSimpleConst, isPythonTautologicalAssert, isRustTautologicalMacro } from "./anti-reward-tautology.ts";
import type { CodeToken } from "./ast-lexer.ts";

const GO_TEST_RECEIVERS = new Set(["t", "b", "tb", "require", "assert"]);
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

export function scanPythonTokens(tokens: readonly CodeToken[], deadLines: ReadonlySet<number>): TokenScanSummary {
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
		const inDead = deadLines.has(t.line);
		if (
			t.kind === "ident" &&
			(t.value === "assert" ||
				(t.value === "self" && t1?.value === "." && t2?.kind === "ident" && t2.value.startsWith("assert")))
		) {
			if (isPythonTautologicalAssert(tokens, i)) tauts.push(makeViolationSite(tokens, i, i + 7, "assert const"));
			else if (!inDead) assertionCount += 1;
		} else if (
			t.kind === "ident" &&
			t.value === "pytest" &&
			t1?.value === "." &&
			(t2?.value === "raises" || t2?.value === "warns" || t2?.value === "fail") &&
			!inDead
		) {
			assertionCount += 1;
		}
		if (
			t.kind === "ident" &&
			t.value === "pytest" &&
			t1?.value === "." &&
			t2?.value === "mark" &&
			t3?.value === "." &&
			t4 &&
			PY_MARK_SKIPS.has(t4.value)
		) {
			skips.push(makeViolationSite(tokens, i, i + 5, `pytest.mark.${t4.value}`));
		} else if (
			t.kind === "ident" &&
			t.value === "pytest" &&
			t1?.value === "." &&
			(t2?.value === "skip" || t2?.value === "xfail")
		) {
			skips.push(makeViolationSite(tokens, i, i + 3, `pytest.${t2.value}`));
		} else if (t.kind === "ident" && t.value === "self" && t1?.value === "." && t2?.value === "skipTest") {
			skips.push(makeViolationSite(tokens, i, i + 3, "self.skipTest"));
		} else if (
			t.kind === "ident" &&
			t.value === "unittest" &&
			t1?.value === "." &&
			t2 &&
			PY_UNITTEST_SKIPS.has(t2.value)
		) {
			skips.push(makeViolationSite(tokens, i, i + 3, `unittest.${t2.value}`));
		}
		if (t.kind === "ident" && t.value === "except") {
			let c = i + 1;
			while (c < tokens.length && tokens[c].value !== ":" && tokens[c].line === t.line) c += 1;
			const b0 = tokens[c + 1]?.value;
			if (
				tokens[c]?.value === ":" &&
				(b0 === "pass" || (b0 === "." && tokens[c + 2]?.value === "." && tokens[c + 3]?.value === "."))
			) {
				catches.push(makeViolationSite(tokens, i, c + 2, "except: pass"));
			}
		}
		const isZeroExit =
			((t.value === "sys" || t.value === "pytest") &&
				t1?.value === "." &&
				t2?.value === "exit" &&
				t3?.value === "(" &&
				(t4?.value === ")" || (t4?.kind === "number" && t4.value === "0" && t5?.value === ")"))) ||
			(t.value === "os" &&
				t1?.value === "." &&
				t2?.value === "_exit" &&
				t3?.value === "(" &&
				t4?.kind === "number" &&
				t4.value === "0" &&
				t5?.value === ")") ||
			((t.value === "exit" || t.value === "quit") &&
				t1?.value === "(" &&
				tokens[i - 1]?.value !== "." &&
				(t2?.value === ")" || (t2?.kind === "number" && t2.value === "0" && t3?.value === ")")));
		if (t.kind === "ident" && isZeroExit) exits.push(makeViolationSite(tokens, i, i + 6, `${t.value}(0)`));
	}
	return finishScanSummary(assertionCount, tauts, skips, catches, exits, false);
}

export function scanRustOrGoTokens(tokens: readonly CodeToken[], language: "rust" | "go"): TokenScanSummary {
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
			if (t.value === "#[" && t1?.value === "cfg" && t2?.value === "(" && t3?.value === "test" && t4?.value === ")")
				hasInlineTests = true;
			if (
				t.value === "#[" &&
				t1?.value === "cfg" &&
				t2?.value === "(" &&
				t3?.value === "any" &&
				t4?.value === "(" &&
				tokens[i + 5]?.value === ")" &&
				tokens[i + 6]?.value === ")"
			) {
				skips.push(makeViolationSite(tokens, i, i + 8, "#[cfg(any())]"));
			}
			if (t.kind === "ident" && RUST_ASSERT_MACROS.has(t.value) && t1?.value === "!") {
				if (isRustTautologicalMacro(tokens, i))
					tauts.push(makeViolationSite(tokens, i, i + 8, `${t.value}!(const)`));
				else if (!inDead) assertionCount += 1;
			}
			if (t.value === "#[" && t1?.value === "ignore" && (t2?.value === "]" || t2?.value === "="))
				skips.push(makeViolationSite(tokens, i, i + 4, "#[ignore]"));
			if (t.value === "let" && t1?.value === "_" && t2?.value === "=") {
				for (
					let end = i + 3;
					end < tokens.length && end < i + 10 && tokens[end].value !== "(" && tokens[end].value !== ";";
					end += 1
				) {
					if (tokens[end].value === "catch_unwind") {
						catches.push(makeViolationSite(tokens, i, end + 1, "let _ = catch_unwind"));
						break;
					}
				}
			}
			if (
				(t.value === "exit" || t.value === "_exit") &&
				t1?.value === "(" &&
				t2?.value === "0" &&
				t3?.value === ")" &&
				i >= 2 &&
				(tokens[i - 2]?.value === "process" || tokens[i - 2]?.value === "libc")
			) {
				exits.push(makeViolationSite(tokens, i - 2, i + 4, "process::exit(0)"));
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
				)
					assertionCount += 1;
				if (t2.value === "Skip" || t2.value === "Skipf" || t2.value === "SkipNow")
					skips.push(makeViolationSite(tokens, i, i + 4, `${t.value}.${t2.value}`));
			}
			if (t.value === "os" && t1?.value === "." && t2?.value === "Exit" && t3?.value === "(" && t4?.value === "0")
				exits.push(makeViolationSite(tokens, i, i + 6, "os.Exit(0)"));
		}
	}
	return finishScanSummary(assertionCount, tauts, skips, catches, exits, hasInlineTests);
}
