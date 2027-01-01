/**
 * Precomputed bilingual (English + Korean) BM25F inverted-index search over subagent specs.
 *
 * Caches compiled postings lists and IDF weights per `specs` array reference via WeakMap
 * so repeated `discover` queries run in O(postings) rather than re-tokenizing every catalog entry.
 */

import type { SubagentTypeSpec } from "./types.ts";

export interface SubagentSearchMatch {
	readonly spec: SubagentTypeSpec;
	readonly score: number;
}

const KO_PARTICLES_RE =
	/(?:으로부터|에서부터|입니다|합니다|하는|하고|하여|하며|해서|으로|에서|에게|한테|까지|부터|보다|처럼|같이|이나|거나|이란|라는|을|를|이|가|은|는|에|의|로|과|와|도|만)$/;

const BILINGUAL_SYNONYMS: ReadonlyArray<{ readonly re: RegExp; readonly expand: readonly string[] }> = [
	{ re: /보안|취약점|시크릿|유출|권한|인증|인가|레드팀/i, expand: ["security", "adversary", "audit", "auth"] },
	{ re: /디버그|디버깅|버그|오류|에러|크래시|회귀|원인/i, expand: ["debug", "debugger", "bug", "regression"] },
	{ re: /테스트|검증|회귀테스트|단위테스트|커버리지|품질/i, expand: ["test", "tester", "qa", "verify", "verifier"] },
	{ re: /성능|느림|지연|병목|벤치마크|최적화|메모리/i, expand: ["perf", "performance", "benchmark", "optimize"] },
	{ re: /프론트|프론트엔드|화면|디자인|레이아웃|접근성/i, expand: ["frontend", "ui", "accessibility", "react"] },
	{ re: /백엔드|엔드포인트|서버|스키마|데이터베이스/i, expand: ["backend", "api", "database", "schema"] },
	{ re: /설계|아키텍처|마이그레이션|계획|기획|분해/i, expand: ["architect", "planner", "plan", "migration"] },
	{ re: /리뷰|감사|검토|코드리뷰/i, expand: ["review", "reviewer", "audit"] },
	{ re: /탐색|검색|조사|파악|구조파악/i, expand: ["explore", "explorer", "research", "researcher"] },
	{ re: /리팩터|리팩터링|정리|간결|최소/i, expand: ["refactor", "minimal", "cleanup"] },
	{ re: /문서|리드미|가이드|주석/i, expand: ["docs", "documentation", "writer"] },
	{ re: /러스트|파이썬|고언어/i, expand: ["rust", "python", "golang"] },
];

interface Posting {
	readonly docIdx: number;
	readonly weightedTf: number;
}

interface CompiledSubagentIndex {
	readonly specs: readonly SubagentTypeSpec[];
	readonly slugs: readonly string[];
	readonly docNorms: Float64Array;
	readonly bonuses: Float64Array;
	readonly postings: Map<string, Posting[]>;
	readonly idf: Map<string, number>;
}

const INDEX_CACHE = new WeakMap<readonly SubagentTypeSpec[], CompiledSubagentIndex>();

function tokenize(text: string): string[] {
	const raw = text.toLowerCase();
	const parts = raw
		.replace(/[^\p{L}\p{N}_-]+/gu, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	const out: string[] = [];
	for (const part of parts) {
		out.push(part);
		if (part.includes("-") || part.includes("_")) {
			for (const sub of part.split(/[-_]+/)) {
				if (sub.length >= 2) out.push(sub);
			}
		}
		if (/[\uac00-\ud7af]/.test(part) && part.length >= 3) {
			const stripped = part.replace(KO_PARTICLES_RE, "");
			if (stripped && stripped !== part && stripped.length >= 2) out.push(stripped);
		}
	}
	return out;
}

function addFieldWeights(counts: Map<string, number>, tokens: readonly string[], weight: number): void {
	for (const tok of tokens) {
		counts.set(tok, (counts.get(tok) ?? 0) + weight);
	}
}

function compileIndex(specs: readonly SubagentTypeSpec[]): CompiledSubagentIndex {
	const n = specs.length;
	const slugs: string[] = new Array(n);
	const docLengths = new Float64Array(n);
	const bonuses = new Float64Array(n);
	const postings = new Map<string, Posting[]>();

	let totalLen = 0;
	for (let i = 0; i < n; i++) {
		const spec = specs[i];
		slugs[i] = spec.name.toLowerCase();
		let bonus = 1;
		if (spec.name.startsWith("omk-")) bonus *= 1.12;
		if (spec.builtIn) bonus *= 1.05;
		bonuses[i] = bonus;

		const nameTokens = tokenize(spec.name);
		const descTokens = tokenize(spec.description);
		const archTokens = tokenize(spec.archetype ?? "");
		const bodyTokens = tokenize(spec.systemPrompt.slice(0, 600));
		const dl = descTokens.length + bodyTokens.length * 0.5 + nameTokens.length;
		docLengths[i] = dl;
		totalLen += dl;

		const weights = new Map<string, number>();
		addFieldWeights(weights, nameTokens, 4.0);
		addFieldWeights(weights, descTokens, 2.2);
		addFieldWeights(weights, archTokens, 0.6);
		addFieldWeights(weights, bodyTokens, 0.7);

		for (const [tok, weightedTf] of weights) {
			let list = postings.get(tok);
			if (!list) {
				list = [];
				postings.set(tok, list);
			}
			list.push({ docIdx: i, weightedTf });
		}
	}

	const avgDl = Math.max(1, totalLen / Math.max(1, n));
	const docNorms = new Float64Array(n);
	const k1 = 1.2;
	const b = 0.75;
	for (let i = 0; i < n; i++) {
		docNorms[i] = k1 * (1 - b + b * (docLengths[i] / avgDl));
	}

	const idf = new Map<string, number>();
	for (const [tok, list] of postings) {
		const df = list.length;
		idf.set(tok, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
	}

	return { specs, slugs, docNorms, bonuses, postings, idf };
}

function getIndex(specs: readonly SubagentTypeSpec[]): CompiledSubagentIndex {
	const cached = INDEX_CACHE.get(specs);
	if (cached) return cached;
	const compiled = compileIndex(specs);
	INDEX_CACHE.set(specs, compiled);
	return compiled;
}

function expandQueryTokens(query: string): string[] {
	const tokens = new Set(tokenize(query));
	for (const entry of BILINGUAL_SYNONYMS) {
		if (entry.re.test(query)) {
			for (const word of entry.expand) tokens.add(word);
		}
	}
	return [...tokens];
}

/** Rank subagent specs for a query using precomputed bilingual BM25F postings. */
export function searchSubagentSpecs(
	specs: readonly SubagentTypeSpec[],
	query: string,
	limit = 10,
): SubagentSearchMatch[] {
	const trimmed = query.trim().toLowerCase();
	const cappedLimit = Math.max(1, Math.min(50, Number.isFinite(limit) ? Math.trunc(limit) : 10));
	if (!trimmed) {
		return [...specs]
			.sort((a, b) => Number(Boolean(b.builtIn)) - Number(Boolean(a.builtIn)) || a.name.localeCompare(b.name))
			.slice(0, cappedLimit)
			.map((spec) => ({ spec, score: spec.builtIn ? 1 : 0 }));
	}

	const queryTokens = expandQueryTokens(trimmed);
	if (queryTokens.length === 0) return [];

	const index = getIndex(specs);
	const n = specs.length;
	const scores = new Float64Array(n);
	const k1Plus1 = 2.2;
	const emptyIdf = Math.log(1 + (n + 0.5) / 0.5);

	for (const tok of queryTokens) {
		const list = index.postings.get(tok);
		if (list) {
			const termIdf = index.idf.get(tok) ?? emptyIdf;
			const matched = new Uint8Array(n);
			for (let j = 0; j < list.length; j++) {
				const p = list[j];
				matched[p.docIdx] = 1;
				scores[p.docIdx] += termIdf * ((p.weightedTf * k1Plus1) / (p.weightedTf + index.docNorms[p.docIdx]));
			}
			if (tok.length >= 3) {
				for (let i = 0; i < n; i++) {
					if (matched[i] === 0 && index.slugs[i].includes(tok)) scores[i] += termIdf * 1.1;
				}
			}
		} else if (tok.length >= 3) {
			for (let i = 0; i < n; i++) {
				if (index.slugs[i].includes(tok)) scores[i] += emptyIdf * 1.1;
			}
		}
	}

	const matches: SubagentSearchMatch[] = [];
	for (let i = 0; i < n; i++) {
		const slug = index.slugs[i];
		let score = scores[i];
		if (slug === trimmed) score += 25;
		else if (slug.startsWith(trimmed)) score += 10;
		else if (slug.includes(trimmed)) score += 4;
		if (score > 0) {
			matches.push({ spec: specs[i], score: Number((score * index.bonuses[i]).toFixed(3)) });
		}
	}

	matches.sort((a, b) => b.score - a.score || a.spec.name.localeCompare(b.spec.name));
	return matches.slice(0, cappedLimit);
}

/** Render a compact summary line list of discovered subagent matches. */
export function formatSubagentDiscovery(matches: readonly SubagentSearchMatch[], totalCount: number): string {
	if (matches.length === 0) {
		return `No matching subagents among ${totalCount} registered type(s).`;
	}
	const lines = [`Showing ${matches.length} of ${totalCount} registered subagent type(s):`];
	for (const { spec, score } of matches) {
		const tags = [
			spec.source ?? (spec.builtIn ? "builtin" : "runtime"),
			spec.archetype ?? (spec.enableWriteTools ? "mutating_builder" : "readonly_scout"),
			`ws=${spec.defaultWorkspaceMode ?? "inherit"}`,
			spec.defaultThinkingLevel ? `think=${spec.defaultThinkingLevel}` : null,
			score > 0 ? `score=${score}` : null,
		]
			.filter(Boolean)
			.join(", ");
		const desc = spec.description.length > 96 ? `${spec.description.slice(0, 95)}…` : spec.description;
		lines.push(`- ${spec.name} [${tags}]: ${desc}`);
	}
	return lines.join("\n");
}
