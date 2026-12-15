/**
 * Workspace-confined multi-language symbol extraction and file scanning for
 * `repo-map-pagerank.ts`. Skips symlinks and build directories fail-closed.
 */

import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

export const DEFAULT_REPO_MAP_MAX_FILES = 400;
export const DEFAULT_REPO_MAP_MAX_FILE_BYTES = 128 * 1024;

export type SymbolKind = "class" | "interface" | "type" | "function" | "const" | "struct" | "trait" | "enum";

export interface SymbolDef {
	readonly name: string;
	readonly kind: SymbolKind;
	readonly line: number;
	readonly signature: string;
}

export interface FileSymbolIndex {
	readonly relPath: string;
	readonly defs: readonly SymbolDef[];
	readonly refTokens: ReadonlySet<string>;
}

export interface ScanWorkspaceSymbolsOptions {
	readonly maxFiles?: number;
	readonly maxFileBytes?: number;
}

const IGNORED_DIRS = new Set([
	".git",
	".hg",
	".svn",
	".next",
	".omk",
	".turbo",
	"__pycache__",
	"build",
	"coverage",
	"dist",
	"node_modules",
	"out",
	"target",
	"vendor",
]);

const CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go"]);
const IDENT_RE = /\b[A-Za-z_][A-Za-z0-9_]+\b/g;
const NOISE_TOKENS = new Set([
	"return",
	"const",
	"let",
	"var",
	"function",
	"export",
	"import",
	"from",
	"class",
	"interface",
	"type",
	"enum",
	"async",
	"await",
	"default",
	"public",
	"private",
	"readonly",
	"string",
	"number",
	"boolean",
	"void",
	"null",
	"undefined",
	"true",
	"false",
	"self",
	"this",
	"def",
	"pub",
	"struct",
	"trait",
	"impl",
	"func",
	"package",
]);

export function normalizePosixRelPath(p: string): string {
	return p
		.replace(/\\/g, "/")
		.split("/")
		.filter((s) => s.length > 0 && s !== "." && s !== "..")
		.join("/");
}

function clipSignature(line: string): string {
	const clean = line
		.trim()
		.replace(/\{[\s\S]*$/, "")
		.replace(/\s+/g, " ")
		.trim();
	return clean.length > 100 ? `${clean.slice(0, 97)}...` : clean;
}

export function extractFileSymbols(relPath: string, content: string): FileSymbolIndex {
	const ext = extname(relPath).toLowerCase();
	const lines = content.split(/\r?\n/);
	const defs: SymbolDef[] = [];
	const definedNames = new Set<string>();
	const addDef = (name: string, kind: SymbolKind, line: number, raw: string): void => {
		if (!name || name.length < 2) return;
		definedNames.add(name);
		if (defs.length < 80) defs.push({ name, kind, line, signature: clipSignature(raw) });
	};

	for (let i = 0; i < lines.length; i += 1) {
		const raw = lines[i];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue;
		const lineNo = i + 1;
		if (ext === ".py") {
			const m = raw.match(/^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
			if (m) addDef(m[2], m[1] === "class" ? "class" : "function", lineNo, raw);
		} else if (ext === ".rs") {
			const m = trimmed.match(
				/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|trait|enum|type)\s+([A-Za-z_][A-Za-z0-9_]*)/,
			);
			if (m) addDef(m[2], m[1] === "fn" ? "function" : (m[1] as SymbolKind), lineNo, raw);
		} else if (ext === ".go") {
			const fnMatch = raw.match(/^func\s+(?:\([^)]*\)\s+)?([A-Za-z_][A-Za-z0-9_]*)/);
			if (fnMatch) {
				addDef(fnMatch[1], "function", lineNo, raw);
			} else {
				const typeMatch = raw.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/);
				if (typeMatch) addDef(typeMatch[1], typeMatch[2] as SymbolKind, lineNo, raw);
			}
		} else {
			const m = raw.match(
				/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|type|function|enum|const)\s+([A-Za-z_][A-Za-z0-9_]*)/,
			);
			if (m && (m[1] !== "const" || raw.startsWith("export "))) addDef(m[2], m[1] as SymbolKind, lineNo, raw);
		}
	}

	const refTokens = new Set<string>();
	for (const match of content.matchAll(IDENT_RE)) {
		const token = match[0];
		if (!NOISE_TOKENS.has(token) && !definedNames.has(token)) refTokens.add(token);
	}
	return { relPath: normalizePosixRelPath(relPath), defs, refTokens };
}

export function scanWorkspaceSymbols(cwd: string, options: ScanWorkspaceSymbolsOptions = {}): FileSymbolIndex[] {
	const rootDir = resolve(cwd);
	let rootReal = rootDir;
	try {
		rootReal = realpathSync(rootDir);
	} catch {
		return [];
	}
	const maxFiles =
		Number.isFinite(options.maxFiles) && (options.maxFiles ?? 0) >= 1
			? Math.trunc(options.maxFiles!)
			: DEFAULT_REPO_MAP_MAX_FILES;
	const maxBytes =
		Number.isFinite(options.maxFileBytes) && (options.maxFileBytes ?? 0) >= 128
			? Math.trunc(options.maxFileBytes!)
			: DEFAULT_REPO_MAP_MAX_FILE_BYTES;
	const queue: string[] = [rootDir];
	const candidates: Array<{ readonly rel: string; readonly full: string }> = [];

	while (queue.length > 0 && candidates.length < maxFiles) {
		const dir = queue.shift()!;
		let entries: string[];
		try {
			entries = readdirSync(dir).sort();
		} catch {
			continue;
		}
		for (const name of entries) {
			if (candidates.length >= maxFiles) break;
			if (IGNORED_DIRS.has(name) || name.includes("\\") || name.includes("\0") || name === "..") continue;
			const full = join(dir, name);
			const rel = relative(rootDir, full);
			if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) continue;
			let st: Stats;
			try {
				st = lstatSync(full);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) {
				queue.push(full);
			} else if (st.isFile() && st.size > 0 && st.size <= maxBytes && CODE_EXTS.has(extname(name).toLowerCase())) {
				candidates.push({ rel: normalizePosixRelPath(rel), full });
			}
		}
	}

	candidates.sort((a, b) => a.rel.localeCompare(b.rel));
	const out: FileSymbolIndex[] = [];
	for (const item of candidates) {
		try {
			const realFile = realpathSync(item.full);
			const realRel = relative(rootReal, realFile);
			if (
				!realRel ||
				realRel === ".." ||
				realRel.startsWith("../") ||
				realRel.startsWith("..\\") ||
				isAbsolute(realRel)
			) {
				continue;
			}
			const buf = readFileSync(realFile);
			if (buf.includes(0)) continue;
			out.push(extractFileSymbols(item.rel, buf.toString("utf8")));
		} catch {
			// Skip unreadable files cleanly.
		}
	}
	return out;
}
