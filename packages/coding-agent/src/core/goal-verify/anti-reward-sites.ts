import type { CodeToken, SourceLanguage } from "./ast-lexer.ts";

export interface ViolationSite {
	readonly line: number;
	readonly fingerprint: string;
}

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

export function finishScanSummary(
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

/** Multiset fingerprint difference matching Rust `omk-verify::added_sites`; defeats swap-bypasses. */
export function findAddedViolationSites(
	before: readonly ViolationSite[],
	after: readonly ViolationSite[],
): ViolationSite[] {
	const pool = new Map<string, number>();
	for (const site of before) pool.set(site.fingerprint, (pool.get(site.fingerprint) ?? 0) + 1);
	const added: ViolationSite[] = [];
	for (const site of after) {
		const remaining = pool.get(site.fingerprint) ?? 0;
		if (remaining > 0) pool.set(site.fingerprint, remaining - 1);
		else added.push(site);
	}
	return added;
}

export function makeViolationSite(
	tokens: readonly CodeToken[],
	startIdx: number,
	endIdx: number,
	detail: string,
): ViolationSite {
	const head = tokens
		.slice(startIdx, Math.min(tokens.length, Math.max(startIdx + 1, endIdx)))
		.map((tok) => tok.value)
		.join(" ")
		.slice(0, 80);
	return { line: tokens[startIdx]?.line ?? 1, fingerprint: `${detail}|${head}` };
}

export function findMatchingDelimiter(
	tokens: readonly CodeToken[],
	openIdx: number,
	open: string,
	close: string,
): number {
	if (tokens[openIdx]?.value !== open) return -1;
	let depth = 0;
	for (let i = openIdx; i < tokens.length; i += 1) {
		const v = tokens[i].value;
		if (v === open) depth += 1;
		else if (v === close) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}

export function splitTopLevelCommas(tokens: readonly CodeToken[]): CodeToken[][] {
	const args: CodeToken[][] = [];
	let start = 0;
	let depth = 0;
	for (let i = 0; i < tokens.length; i += 1) {
		const v = tokens[i].value;
		if (v === "(" || v === "[" || v === "{") depth += 1;
		else if (v === ")" || v === "]" || v === "}") depth = Math.max(0, depth - 1);
		else if (v === "," && depth === 0) {
			if (i > start) args.push(tokens.slice(start, i));
			start = i + 1;
		}
	}
	if (start < tokens.length) args.push(tokens.slice(start));
	return args;
}

export function unwrapParens(tokens: readonly CodeToken[]): readonly CodeToken[] {
	let cur = tokens;
	while (cur.length >= 2 && cur[0].value === "(" && findMatchingDelimiter(cur, 0, "(", ")") === cur.length - 1) {
		cur = cur.slice(1, -1);
	}
	return cur;
}

export function isConstTruthy(val: string): boolean {
	return val === "b:1" || (val.startsWith("n:") && val !== "n:0") || (val.startsWith("s:") && val !== "s:");
}

/** Token indices inside provably-false `if (false) { ... }` / `if false { ... }` consequences. */
export function findDeadFalseBranchTokens(
	tokens: readonly CodeToken[],
	language: SourceLanguage,
	evalSimpleConst: (slice: readonly CodeToken[]) => string | undefined,
): Set<number> {
	const dead = new Set<number>();
	if (language !== "js-ts" && language !== "rust") return dead;
	for (let i = 0; i < tokens.length; i += 1) {
		if (tokens[i].kind !== "ident" || tokens[i].value !== "if") continue;
		let bodyIdx = -1;
		let cond: readonly CodeToken[] = [];
		if (tokens[i + 1]?.value === "(") {
			const close = findMatchingDelimiter(tokens, i + 1, "(", ")");
			if (close < 0) continue;
			cond = tokens.slice(i + 2, close);
			bodyIdx = close + 1;
		} else if (language === "rust") {
			let j = i + 1;
			while (j < tokens.length && tokens[j].value !== "{") j += 1;
			cond = tokens.slice(i + 1, j);
			bodyIdx = j;
		}
		if (bodyIdx < 0 || tokens[bodyIdx]?.value !== "{") continue;
		const cv = evalSimpleConst(cond);
		if (cv === undefined || isConstTruthy(cv)) continue;
		const end = findMatchingDelimiter(tokens, bodyIdx, "{", "}");
		if (end > bodyIdx) for (let k = bodyIdx; k <= end; k += 1) dead.add(k);
	}
	return dead;
}

export function findDeadPythonFalseBranchLines(source: string): Set<number> {
	const dead = new Set<number>();
	const lines = source.split(/\r?\n/);
	let blockIndent: number | undefined;
	for (let i = 0; i < lines.length; i += 1) {
		const raw = lines[i];
		const trimmed = raw.trim();
		const indent = raw.search(/\S/);
		if (blockIndent !== undefined) {
			if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
			if (indent > blockIndent) {
				dead.add(i + 1);
				continue;
			}
			blockIndent = undefined;
		}
		if (/^if\s+(?:False|0|\(\s*False\s*\))\s*:/.test(trimmed)) blockIndent = indent;
	}
	return dead;
}
