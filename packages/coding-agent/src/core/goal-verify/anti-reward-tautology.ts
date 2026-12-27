import {
	findMatchingDelimiter,
	isConstTruthy,
	splitTopLevelCommas,
	unwrapParens,
} from "./anti-reward-sites.ts";
import type { CodeToken } from "./ast-lexer.ts";

const CONST_KEYWORDS: ReadonlySet<string> = new Set([
	"true",
	"false",
	"True",
	"False",
	"None",
	"null",
	"undefined",
]);

function isPureChain(tokens: readonly CodeToken[]): string | undefined {
	const t = unwrapParens(tokens);
	if (t.length === 0) return undefined;
	let idx = t[0].value === "&" ? 1 : 0;
	const first = t[idx];
	if (!first || first.kind !== "ident" || CONST_KEYWORDS.has(first.value)) return undefined;
	const parts = [first.value];
	idx += 1;
	while (idx < t.length) {
		const sep = t[idx];
		const next = t[idx + 1];
		if ((sep.value === "." || sep.value === "::") && next?.kind === "ident") {
			parts.push(`${sep.value}${next.value}`);
			idx += 2;
		} else {
			return undefined;
		}
	}
	return parts.join("");
}

function findTopLevelComparison(
	tokens: readonly CodeToken[],
): { readonly lhs: readonly CodeToken[]; readonly op: string; readonly rhs: readonly CodeToken[] } | undefined {
	let depth = 0;
	for (let i = 0; i < tokens.length; i += 1) {
		const v = tokens[i].value;
		if (v === "(" || v === "[" || v === "{") depth += 1;
		else if (v === ")" || v === "]" || v === "}") depth = Math.max(0, depth - 1);
		if (depth !== 0) continue;
		const v1 = tokens[i + 1]?.value;
		const v2 = tokens[i + 2]?.value;
		if (v === "=" && v1 === "=" && v2 === "=") return { lhs: tokens.slice(0, i), op: "===", rhs: tokens.slice(i + 3) };
		if (v === "!" && v1 === "=" && v2 === "=") return { lhs: tokens.slice(0, i), op: "!==", rhs: tokens.slice(i + 3) };
		if (v === "=" && v1 === "=") return { lhs: tokens.slice(0, i), op: "==", rhs: tokens.slice(i + 2) };
		if (v === "!" && v1 === "=") return { lhs: tokens.slice(0, i), op: "!=", rhs: tokens.slice(i + 2) };
		if (v === "is" && v1 === "not") return { lhs: tokens.slice(0, i), op: "is not", rhs: tokens.slice(i + 2) };
		if (v === "is") return { lhs: tokens.slice(0, i), op: "is", rhs: tokens.slice(i + 1) };
	}
	return undefined;
}

export function evalSimpleConst(tokens: readonly CodeToken[]): string | undefined {
	const t = unwrapParens(tokens);
	if (t.length === 0) return undefined;
	if (t.length === 1) {
		const tok = t[0];
		if (tok.kind === "ident") {
			if (tok.value === "true" || tok.value === "True") return "b:1";
			if (tok.value === "false" || tok.value === "False") return "b:0";
			if (tok.value === "null" || tok.value === "None") return "null";
			return tok.value === "undefined" ? "undef" : undefined;
		}
		if (tok.kind === "number") {
			const cleaned = tok.value.replace(/_/g, "").replace(/(?:i|u)(?:8|16|32|64|128|size)$/i, "");
			return /^\d+$/.test(cleaned) ? `n:${BigInt(cleaned).toString()}` : undefined;
		}
		return tok.kind === "string" ? `s:${tok.value}` : undefined;
	}
	if (t[0].value === "!" || (t[0].kind === "ident" && t[0].value === "not")) {
		const inner = evalSimpleConst(t.slice(1));
		return inner === undefined ? undefined : isConstTruthy(inner) ? "b:0" : "b:1";
	}
	if (t.length === 2 && t[0].value === "(" && t[1].value === ")") return "null";
	const cmp = findTopLevelComparison(t);
	if (!cmp) return undefined;
	const lv = evalSimpleConst(cmp.lhs);
	const rv = evalSimpleConst(cmp.rhs);
	if (lv === undefined || rv === undefined) return undefined;
	const eq = lv === rv;
	return (cmp.op === "===" || cmp.op === "==" || cmp.op === "is" ? eq : !eq) ? "b:1" : "b:0";
}

function argsEqual(lhs: readonly CodeToken[], rhs: readonly CodeToken[]): boolean | undefined {
	const lv = evalSimpleConst(lhs);
	const rv = evalSimpleConst(rhs);
	if (lv !== undefined && rv !== undefined) return lv === rv;
	const lk = isPureChain(lhs);
	const rk = isPureChain(rhs);
	return lk !== undefined && rk !== undefined && lk === rk ? true : undefined;
}

function isBoolExprTautology(expr: readonly CodeToken[]): boolean {
	const cv = evalSimpleConst(expr);
	if (cv !== undefined && isConstTruthy(cv)) return true;
	const cmp = findTopLevelComparison(unwrapParens(expr));
	if (!cmp) return false;
	return cmp.op === "===" || cmp.op === "==" || cmp.op === "is"
		? argsEqual(cmp.lhs, cmp.rhs) === true
		: argsEqual(cmp.lhs, cmp.rhs) === false;
}

function checkEqArgs(
	args: readonly (readonly CodeToken[])[],
	expectEqual: boolean,
): boolean {
	return args[0] !== undefined && args[1] !== undefined && argsEqual(args[0], args[1]) === expectEqual;
}

export function isJsTsTautologicalExpect(tokens: readonly CodeToken[], expectIdx: number): boolean {
	const closeIdx = findMatchingDelimiter(tokens, expectIdx + 1, "(", ")");
	if (closeIdx < 0) return false;
	const subj = tokens.slice(expectIdx + 2, closeIdx);
	let cursor = closeIdx + 1;
	let negated = false;
	while (tokens[cursor]?.value === "." && tokens[cursor + 1]?.value === "not") {
		negated = !negated;
		cursor += 2;
	}
	if (tokens[cursor]?.value !== "." || tokens[cursor + 1]?.kind !== "ident") return false;
	const matcher = tokens[cursor + 1].value;
	const mClose = findMatchingDelimiter(tokens, cursor + 2, "(", ")");
	if (mClose < 0) return false;
	const expected = tokens.slice(cursor + 3, mClose);
	const sv = evalSimpleConst(subj);
	if (matcher === "toBeTruthy") return sv !== undefined && (negated ? !isConstTruthy(sv) : isConstTruthy(sv));
	if (matcher === "toBeFalsy") return sv !== undefined && (negated ? isConstTruthy(sv) : !isConstTruthy(sv));
	if (matcher === "toBeDefined") return sv !== undefined && (negated ? sv === "undef" : sv !== "undef");
	if (matcher === "toBeUndefined") return sv !== undefined && (negated ? sv !== "undef" : sv === "undef");
	if (matcher === "toBeNull") return sv !== undefined && (negated ? sv !== "null" : sv === "null");
	if (matcher === "toBe" || matcher === "toEqual" || matcher === "toStrictEqual") {
		return argsEqual(subj, expected) === !negated;
	}
	return false;
}

export function isJsTsTautologicalAssert(tokens: readonly CodeToken[], assertIdx: number): boolean {
	if (tokens[assertIdx + 1]?.value === "(") {
		const close = findMatchingDelimiter(tokens, assertIdx + 1, "(", ")");
		if (close < 0) return false;
		const args = splitTopLevelCommas(tokens.slice(assertIdx + 2, close));
		const name = tokens[assertIdx].value;
		if (name === "assert") return args[0] !== undefined && isBoolExprTautology(args[0]);
		if (name === "assertEquals" || name === "assertStrictEquals") return checkEqArgs(args, true);
		return name === "assertNotEquals" && checkEqArgs(args, false);
	}
	if (tokens[assertIdx + 1]?.value !== "." || tokens[assertIdx + 2]?.kind !== "ident") return false;
	const method = tokens[assertIdx + 2].value;
	const close = findMatchingDelimiter(tokens, assertIdx + 3, "(", ")");
	if (close < 0) return false;
	const args = splitTopLevelCommas(tokens.slice(assertIdx + 4, close));
	if (method === "ok" || method === "isTrue") return args[0] !== undefined && isBoolExprTautology(args[0]);
	if (method === "isFalse") {
		const v = args[0] !== undefined ? evalSimpleConst(args[0]) : undefined;
		return v !== undefined && !isConstTruthy(v);
	}
	if (method === "equal" || method === "strictEqual" || method === "deepEqual" || method === "deepStrictEqual") {
		return checkEqArgs(args, true);
	}
	return (method === "notEqual" || method === "notStrictEqual") && checkEqArgs(args, false);
}

export function isPythonTautologicalAssert(tokens: readonly CodeToken[], assertIdx: number): boolean {
	const name = tokens[assertIdx].value;
	if (name === "assert") {
		const line = tokens[assertIdx].line;
		let end = assertIdx + 1;
		let depth = 0;
		while (end < tokens.length && (depth > 0 || (tokens[end].line === line && tokens[end].value !== ","))) {
			const v = tokens[end].value;
			if (v === "(" || v === "[" || v === "{") depth += 1;
			else if (v === ")" || v === "]" || v === "}") depth = Math.max(0, depth - 1);
			end += 1;
		}
		return isBoolExprTautology(tokens.slice(assertIdx + 1, end));
	}
	if (name !== "self" || tokens[assertIdx + 1]?.value !== ".") return false;
	const method = tokens[assertIdx + 2]?.value;
	const close = findMatchingDelimiter(tokens, assertIdx + 3, "(", ")");
	if (close < 0) return false;
	const args = splitTopLevelCommas(tokens.slice(assertIdx + 4, close));
	if (method === "assertTrue") return args[0] !== undefined && isBoolExprTautology(args[0]);
	if (method === "assertFalse") {
		const v = args[0] !== undefined ? evalSimpleConst(args[0]) : undefined;
		return v !== undefined && !isConstTruthy(v);
	}
	if (method === "assertEqual" || method === "assertIs") return checkEqArgs(args, true);
	return (method === "assertNotEqual" || method === "assertIsNot") && checkEqArgs(args, false);
}

export function isRustTautologicalMacro(tokens: readonly CodeToken[], macroIdx: number): boolean {
	const name = tokens[macroIdx].value;
	if (tokens[macroIdx + 1]?.value !== "!") return false;
	const close = findMatchingDelimiter(tokens, macroIdx + 2, "(", ")");
	if (close < 0) return false;
	const args = splitTopLevelCommas(tokens.slice(macroIdx + 3, close));
	if (name === "assert" || name === "debug_assert") return args[0] !== undefined && isBoolExprTautology(args[0]);
	if (name === "assert_eq" || name === "debug_assert_eq") return checkEqArgs(args, true);
	return (name === "assert_ne" || name === "debug_assert_ne") && checkEqArgs(args, false);
}
