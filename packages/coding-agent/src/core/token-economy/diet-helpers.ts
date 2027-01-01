/**
 * Zero-import bash segment keying and ANSI/log folding helpers for TrajectoryDiet.
 */

const BASH_PREFIX_TOKENS = new Set(["sudo", "nice", "time", "nohup", "command", "exec"]);
const BASH_SCRIPT_RE = /\.(py|sh|js|ts|pl|R)$/;
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const NORM_NOISE_RE =
	/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b|\b0x[0-9a-f]+\b|\b\d+\b/gi;

function segmentKey(seg: string): string | null {
	const tokens = seg.trim().split(/\s+/).filter(Boolean);
	let start = 0;
	while (start < tokens.length && (BASH_PREFIX_TOKENS.has(tokens[start]) || /^\w+=/.test(tokens[start]))) start++;
	const body = tokens.slice(start);
	if (body.length === 0 || body[0] === "cd" || body[0] === "export") return null;
	for (const tok of body) if (tok.includes("/") || BASH_SCRIPT_RE.test(tok)) return tok;
	return body.slice(0, 2).join(" ");
}

export function extractBashCommandKey(command: string): string | null {
	const keys = command
		.split("<<")[0]
		.split(/&&|\|\||;|\||\n/)
		.map(segmentKey)
		.filter((k): k is string => k !== null);
	return keys.length > 0 ? keys.join(" && ") : null;
}

function normalizeLogLine(line: string): string {
	return line.replace(NORM_NOISE_RE, "<*>").trim();
}

/** Strip ANSI codes, resolve `\r` overwrites, and fold runs of >=4 structurally identical lines. */
export function compactUselessLogNoise(text: string): { readonly text: string; readonly foldedLines: number } {
	if (!text.includes("\x1b") && !text.includes("\r") && text.length < 256) {
		return { text, foldedLines: 0 };
	}
	const cleaned = text.replace(ANSI_ESCAPE_RE, "");
	const rawLines = cleaned.split("\n");
	const lines = rawLines.map((line) => {
		if (!line.includes("\r")) return line;
		const parts = line.split("\r").filter((part) => part.length > 0);
		return parts.length > 0 ? parts[parts.length - 1] : "";
	});

	const out: string[] = [];
	let foldedLines = 0;
	let i = 0;
	while (i < lines.length) {
		const sig = normalizeLogLine(lines[i]);
		if (sig.length < 8) {
			out.push(lines[i]);
			i += 1;
			continue;
		}
		let j = i + 1;
		while (j < lines.length && normalizeLogLine(lines[j]) === sig) j += 1;
		const runLen = j - i;
		if (runLen >= 4) {
			out.push(lines[i]);
			out.push(`[... ${runLen - 2} similar lines folded by agent-diet ...]`);
			out.push(lines[j - 1]);
			foldedLines += runLen - 2;
		} else {
			for (let k = i; k < j; k++) out.push(lines[k]);
		}
		i = j;
	}
	const next = out.join("\n");
	if (next === text) return { text, foldedLines: 0 };
	const removedLines = Math.max(foldedLines, Math.max(0, rawLines.length - out.length));
	return { text: next, foldedLines: removedLines > 0 ? removedLines : text !== next ? 1 : 0 };
}
