/**
 * Path matching and shell/patch target extraction helpers for the Work Packet
 * Pre-Tool Guard (`wpl-pre-tool-guard-extension.ts`).
 */

import { isAbsolute, relative } from "node:path";

const SAFE_DEV_PATHS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/stdin"]);
const URL_TOKEN_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SHELL_MUTATING_CMDS = new Set(["rm", "mv", "cp", "tee", "touch", "ln", "chmod", "chown", "truncate", "dd"]);

interface BashToken {
	readonly text: string;
	readonly kind: "op" | "word";
	readonly fullyQuoted: boolean;
}

export function normalizePosix(raw: string): string {
	return raw
		.replace(/\\/g, "/")
		.split("/")
		.filter((seg) => seg.length > 0 && seg !== ".")
		.join("/");
}

function globToRegExp(glob: string): RegExp {
	const norm = normalizePosix(glob);
	let pattern = "^";
	for (let i = 0; i < norm.length; i += 1) {
		const ch = norm[i];
		if (ch === "*" && norm[i + 1] === "*") {
			if (norm[i + 2] === "/") {
				pattern += "(?:.*/)?";
				i += 2;
			} else {
				pattern += ".*";
				i += 1;
			}
		} else if (ch === "*") {
			pattern += "[^/]*";
		} else if (ch === "?") {
			pattern += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			pattern += `\\${ch}`;
		} else {
			pattern += ch;
		}
	}
	return new RegExp(`${pattern}$`);
}

export function pathMatches(filePath: string, rule: string): boolean {
	const p = normalizePosix(filePath);
	const r = normalizePosix(rule);
	if (!r) return false;
	if (!r.includes("*") && !r.includes("?")) return p === r || p.startsWith(`${r}/`);
	return globToRegExp(r).test(p);
}

function tokenizeBashOutsideQuotes(command: string): BashToken[] {
	const out: BashToken[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	let hadQuoted = false;
	let hadUnquoted = false;
	const flushWord = (): void => {
		if (cur.length === 0 && !hadQuoted) return;
		out.push({ text: cur, kind: "word", fullyQuoted: hadQuoted && !hadUnquoted });
		cur = "";
		hadQuoted = false;
		hadUnquoted = false;
	};
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i];
		const next = command[i + 1];
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < command.length) {
				cur += next;
				i += 1;
			} else if (ch === quote) {
				quote = null;
			} else {
				cur += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			hadQuoted = true;
		} else if (/\s/.test(ch)) {
			flushWord();
		} else if (ch === ";") {
			flushWord();
			out.push({ text: ";", kind: "op", fullyQuoted: false });
		} else if (ch === "|") {
			flushWord();
			if (next === "|") {
				out.push({ text: "||", kind: "op", fullyQuoted: false });
				i += 1;
			} else {
				out.push({ text: "|", kind: "op", fullyQuoted: false });
			}
		} else if (ch === "&" && next === "&") {
			flushWord();
			out.push({ text: "&&", kind: "op", fullyQuoted: false });
			i += 1;
		} else if (ch === "&" && next === ">") {
			flushWord();
			const op = command[i + 2] === ">" ? "&>>" : "&>";
			out.push({ text: op, kind: "op", fullyQuoted: false });
			i += op.length - 1;
		} else if (ch === ">") {
			const fdPrefix = !hadQuoted && /^\d+$/.test(cur) ? cur : "";
			if (fdPrefix) {
				cur = "";
				hadUnquoted = false;
			} else {
				flushWord();
			}
			const suffix = next === ">" || next === "|" ? `>${next}` : ">";
			out.push({ text: `${fdPrefix}${suffix}`, kind: "op", fullyQuoted: false });
			i += suffix.length - 1;
		} else if (ch === "&" && cur.length > 0 && !cur.startsWith("&")) {
			flushWord();
			out.push({ text: "&", kind: "op", fullyQuoted: false });
		} else {
			cur += ch;
			hadUnquoted = true;
		}
	}
	flushWord();
	return out;
}

function cleanBashTarget(raw: string): string {
	return raw.replace(/^['"`(]+|['"`,;)|&]+$/g, "");
}

function isInspectableBashPath(target: string): boolean {
	return target.length > 0 && !target.startsWith("&") && !SAFE_DEV_PATHS.has(target) && !URL_TOKEN_RE.test(target);
}

function extractBashTargets(command: string): string[] {
	const tokens = tokenizeBashOutsideQuotes(command);
	const rawPaths: string[] = [];
	let activeMutCmd = false;
	for (let i = 0; i < tokens.length; i += 1) {
		const { text: token, kind, fullyQuoted } = tokens[i];
		if (kind === "op") {
			if (token.includes(">")) {
				const nextWord = tokens[i + 1];
				if (nextWord && nextWord.kind === "word") {
					const target = cleanBashTarget(nextWord.text);
					if (isInspectableBashPath(target)) rawPaths.push(target);
					i += 1;
				}
			} else {
				activeMutCmd = false;
			}
			continue;
		}
		if (!fullyQuoted && SHELL_MUTATING_CMDS.has(token)) {
			activeMutCmd = true;
			continue;
		}
		if (activeMutCmd) {
			if (token.startsWith("-")) {
				const eqIdx = token.indexOf("=");
				if (eqIdx > 0) {
					const target = cleanBashTarget(token.slice(eqIdx + 1));
					if (isInspectableBashPath(target)) rawPaths.push(target);
				}
				continue;
			}
			const eqIdx = token.indexOf("=");
			const candidate = eqIdx > 0 && !fullyQuoted ? token.slice(eqIdx + 1) : token;
			const target = cleanBashTarget(candidate);
			if (isInspectableBashPath(target)) rawPaths.push(target);
			continue;
		}
		if (fullyQuoted) continue;
		for (const fragment of token.split(/(?:<{1,2}|=)/)) {
			const cleaned = cleanBashTarget(fragment);
			if (
				isInspectableBashPath(cleaned) &&
				(cleaned.includes("/") || cleaned.includes(".env") || cleaned === ".." || cleaned.startsWith("."))
			) {
				rawPaths.push(cleaned);
			}
		}
	}
	return rawPaths;
}

export function extractTargetPaths(toolName: string, input: unknown, cwd: string): string[] {
	if (!input || typeof input !== "object") return [];
	const rec = input as Record<string, unknown>;
	const rawPaths: string[] = [];
	if (toolName === "apply_patch" && typeof rec.patch === "string") {
		for (const m of rec.patch.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to):\s*(.+)$/gm)) {
			if (m[1]?.trim()) rawPaths.push(m[1].trim());
		}
	} else if (toolName === "bash" && typeof rec.command === "string") {
		rawPaths.push(...extractBashTargets(rec.command));
	} else if (typeof rec.path === "string" && rec.path.trim()) {
		rawPaths.push(rec.path.trim());
	}
	return rawPaths.map((p) => {
		if (p.includes("\0")) return p;
		if (isAbsolute(p)) return normalizePosix(relative(cwd, p));
		return normalizePosix(p);
	});
}
