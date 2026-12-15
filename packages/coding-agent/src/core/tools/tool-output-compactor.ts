import { stripAnsi } from "../../utils/ansi.ts";

export interface ToolOutputCompactionOptions {
	/** Minimum consecutive identical/normalized lines before folding (default: 3). */
	readonly minRepeatRun?: number;
	/** Maximum consecutive blank lines kept (default: 1). */
	readonly maxConsecutiveBlankLines?: number;
	/** Normalize and fold repeating leading CI timestamps (default: true). */
	readonly normalizeTimestamps?: boolean;
	/** Collapse consecutive multi-line progress bar and spinner updates to final state (default: true). */
	readonly normalizeProgressBars?: boolean;
}

export interface ToolOutputCompactionResult {
	readonly text: string;
	readonly originalBytes: number;
	readonly compactedBytes: number;
	readonly savedBytes: number;
	readonly collapsedDuplicateLines: number;
	readonly collapsedProgressLines: number;
	readonly collapsedBlankLines: number;
	readonly strippedTimestamps: number;
	readonly strippedAnsi: boolean;
	readonly applied: boolean;
}

const EXTRA_ESCAPE_RE =
	/\u009D[^\n]*?(?:\u0007|\u001B\\|\u009C)|\u001B[PX^_][^\n]*?(?:\u0007|\u001B\\|\u009C)|\u001B[()][0-2AB]|\u001B[=>78DEMc]/g;
const ISO_CI_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})[ \t]+/;
const LEADING_TS_RE =
	/^(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\[(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\]|\d{2}:\d{2}:\d{2}(?:\.\d+)?)[ \t]+/;
const PROTECTED_SIGNAL_RE =
	/^(?:@@ |diff --git |\+\+\+ |--- |\s+at\s+)|\b(?:fail(?:ed)?|error|fatal|assertionerror|typeerror|referenceerror|rangeerror|syntaxerror|exception|traceback)\b|panic:|error\[e\d+\]/i;
const ASCII_BAR_RE = /\[(?:[=>#*][=>#*\-._ |]{3,}|[=>#*\-._ |]{3,}[=>#*])\]/g;
const UNICODE_BAR_RE = /[█▓▒░▇▆▅▄▃▂▁■□]{4,}/g;
const SPINNER_LEAD_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷◐◓◑◒][ \t]+/;
const TABLE_ROW_RE = /[│┌┐└┘├┤┬┴┼]|^\s*\|/;
const PROGRESS_HINT_RE =
	/\b(?:Downloading|Uploading|Receiving|Resolving|Compressing|Building|Compiling|Fetching|Installing|Extracting|Progress|Cloning|Pulling|Pushing|Copying|Syncing|Unpacking|Waiting)\b.*\b\d{1,3}(?:\.\d+)?%/i;
const PROGRESS_NUM_RE =
	/\b\d+(?:\.\d+)?%|\(\d+\/\d+\)|\b\d+\/\d+\b|\b\d+(?:\.\d+)?[ \t]*(?:B|KB|KiB|MB|MiB|GB|GiB)(?:\/s)?\b|\b\d+(?:\.\d+)?(?:ms|s|m)\b/gi;

function stripTerminalEscapes(raw: string): string {
	const stripped = stripAnsi(raw);
	return stripped.includes("\u001B") || stripped.includes("\u009D") ? stripped.replace(EXTRA_ESCAPE_RE, "") : stripped;
}

function resolveCarriageReturns(line: string): string {
	if (!line.includes("\r")) return line;
	const frames = line.split("\r").filter((segment) => segment.length > 0);
	return frames.length === 0 ? "" : frames[frames.length - 1];
}

function resolveBackspaces(line: string): string {
	if (!line.includes("\b")) return line;
	const chars: string[] = [];
	for (const ch of line) {
		if (ch === "\b") {
			if (chars.length > 0) chars.pop();
		} else {
			chars.push(ch);
		}
	}
	return chars.join("");
}

function progressLineKey(line: string): string | undefined {
	if (PROTECTED_SIGNAL_RE.test(line) || TABLE_ROW_RE.test(line)) return undefined;
	const body = line.replace(LEADING_TS_RE, "");
	if (PROTECTED_SIGNAL_RE.test(body)) return undefined;
	const hasBar = ASCII_BAR_RE.test(body) || UNICODE_BAR_RE.test(body);
	ASCII_BAR_RE.lastIndex = 0;
	UNICODE_BAR_RE.lastIndex = 0;
	const hasSpinner = SPINNER_LEAD_RE.test(body);
	if (!hasBar && !hasSpinner && !PROGRESS_HINT_RE.test(body)) return undefined;
	const key = body
		.replace(SPINNER_LEAD_RE, "")
		.replace(ASCII_BAR_RE, "<BAR>")
		.replace(UNICODE_BAR_RE, "<BAR>")
		.replace(PROGRESS_NUM_RE, "<N>")
		.replace(/[ \t]+/g, " ")
		.trim();
	return key.length > 0 ? key : undefined;
}

function duplicateLineKey(line: string, normalizeTimestamps: boolean): string {
	if (!normalizeTimestamps || PROTECTED_SIGNAL_RE.test(line)) return line;
	const stripped = line.replace(LEADING_TS_RE, "");
	return stripped.length > 0 && !PROTECTED_SIGNAL_RE.test(stripped) ? stripped : line;
}

function runBytes(lines: readonly string[], start: number, end: number): number {
	let total = 0;
	for (let k = start; k < end; k += 1) {
		total += Buffer.byteLength(lines[k], "utf8") + (k > start ? 1 : 0);
	}
	return total;
}

/**
 * Deterministic, signal-preserving tool output compactor:
 * removes ANSI/terminal escape noise, resolves carriage-return and backspace frames,
 * normalizes repeating CI timestamps, collapses consecutive progress-bar updates to final state,
 * folds consecutive identical boilerplate lines, and bounds consecutive blank runs.
 */
export function compactToolOutput(raw: string, options: ToolOutputCompactionOptions = {}): ToolOutputCompactionResult {
	const originalBytes = Buffer.byteLength(raw, "utf8");
	if (originalBytes === 0) {
		return {
			text: raw,
			originalBytes: 0,
			compactedBytes: 0,
			savedBytes: 0,
			collapsedDuplicateLines: 0,
			collapsedProgressLines: 0,
			collapsedBlankLines: 0,
			strippedTimestamps: 0,
			strippedAnsi: false,
			applied: false,
		};
	}

	const rawMinRepeat = options.minRepeatRun ?? 3;
	const rawMaxBlank = options.maxConsecutiveBlankLines ?? 1;
	const minRepeatRun = Number.isFinite(rawMinRepeat) ? Math.max(2, Math.floor(rawMinRepeat)) : 3;
	const maxBlank = Number.isFinite(rawMaxBlank) ? Math.max(1, Math.floor(rawMaxBlank)) : 1;
	const normalizeTimestamps = options.normalizeTimestamps ?? true;
	const normalizeProgressBars = options.normalizeProgressBars ?? true;

	const normalizedLineEndings = raw.replace(/\r\n/g, "\n");
	const noAnsi = stripTerminalEscapes(normalizedLineEndings);
	const strippedAnsi = noAnsi !== normalizedLineEndings;

	const rawLines = noAnsi
		.split("\n")
		.map((line) => resolveBackspaces(resolveCarriageReturns(line)).replace(/[ \t]+$/, ""));

	let strippedTimestamps = 0;
	let lines = rawLines;
	if (normalizeTimestamps) {
		let isoTsCount = 0;
		for (const line of rawLines) {
			if (ISO_CI_TS_RE.test(line) && !PROTECTED_SIGNAL_RE.test(line)) isoTsCount += 1;
		}
		if (isoTsCount >= minRepeatRun) {
			lines = rawLines.map((line) => {
				if (PROTECTED_SIGNAL_RE.test(line)) return line;
				const stripped = line.replace(ISO_CI_TS_RE, "");
				if (stripped !== line && stripped.length > 0) {
					strippedTimestamps += 1;
					return stripped;
				}
				return line;
			});
		}
	}

	const out: string[] = [];
	let collapsedDuplicateLines = 0;
	let collapsedProgressLines = 0;
	let collapsedBlankLines = 0;
	let blankRun = 0;

	let i = 0;
	while (i < lines.length) {
		const current = lines[i];
		if (current.trim().length === 0) {
			blankRun += 1;
			if (blankRun <= maxBlank) {
				out.push("");
			} else {
				collapsedBlankLines += 1;
			}
			i += 1;
			continue;
		}
		blankRun = 0;

		const dupKey = duplicateLineKey(current, normalizeTimestamps);
		let dupEnd = i + 1;
		while (dupEnd < lines.length && duplicateLineKey(lines[dupEnd], normalizeTimestamps) === dupKey) {
			dupEnd += 1;
		}
		const dupLen = dupEnd - i;
		if (dupLen >= minRepeatRun) {
			const omitted = dupLen - 1;
			const representative = dupKey;
			const marker = `[... repeated ${omitted} more times]`;
			const rawRun = runBytes(lines, i, dupEnd);
			const folded = Buffer.byteLength(representative, "utf8") + 1 + Buffer.byteLength(marker, "utf8");
			if (folded < rawRun) {
				collapsedDuplicateLines += omitted;
				out.push(representative, marker);
			} else {
				for (let k = i; k < dupEnd; k += 1) out.push(lines[k]);
			}
			i = dupEnd;
			continue;
		}

		if (normalizeProgressBars) {
			const pKey = progressLineKey(current);
			if (pKey !== undefined) {
				let progEnd = i + 1;
				while (progEnd < lines.length && progressLineKey(lines[progEnd]) === pKey) {
					progEnd += 1;
				}
				const progLen = progEnd - i;
				if (progLen >= minRepeatRun) {
					const omitted = progLen - 1;
					const finalLine = lines[progEnd - 1];
					const marker = `[... ${omitted} progress updates omitted]`;
					const rawRun = runBytes(lines, i, progEnd);
					const folded = Buffer.byteLength(marker, "utf8") + 1 + Buffer.byteLength(finalLine, "utf8");
					if (folded < rawRun) {
						collapsedProgressLines += omitted;
						out.push(marker, finalLine);
						i = progEnd;
						continue;
					}
				}
			}
		}

		for (let k = i; k < dupEnd; k += 1) out.push(lines[k]);
		i = dupEnd;
	}

	const candidate = out.join("\n");
	const candidateBytes = Buffer.byteLength(candidate, "utf8");
	if (candidateBytes > originalBytes) {
		return {
			text: raw,
			originalBytes,
			compactedBytes: originalBytes,
			savedBytes: 0,
			collapsedDuplicateLines: 0,
			collapsedProgressLines: 0,
			collapsedBlankLines: 0,
			strippedTimestamps: 0,
			strippedAnsi: false,
			applied: false,
		};
	}

	const applied = candidate !== raw;
	return {
		text: candidate,
		originalBytes,
		compactedBytes: candidateBytes,
		savedBytes: originalBytes - candidateBytes,
		collapsedDuplicateLines,
		collapsedProgressLines,
		collapsedBlankLines,
		strippedTimestamps,
		strippedAnsi,
		applied,
	};
}
