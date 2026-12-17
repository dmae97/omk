/**
 * Pure deterministic indentation translation for Stage 3 (`trim`) edit matches.
 *
 * Preserves existing indentation style when file and edit share spaces or tabs,
 * and translates deterministically between consistent tab and space units while
 * failing closed (`mixed_indent`) on internally mixed or fractional indentation.
 */

function splitLines(text: string): { readonly lines: string[]; readonly trailingNewline: boolean } {
	return text.endsWith("\n")
		? { lines: text.slice(0, -1).split("\n"), trailingNewline: true }
		: { lines: text.split("\n"), trailingNewline: false };
}

function leadingWhitespace(line: string): string {
	let end = 0;
	while (end < line.length && (line.charCodeAt(end) === 32 || line.charCodeAt(end) === 9)) end += 1;
	return line.slice(0, end);
}

function analyzeIndent(lines: readonly string[]): { hasSpace: boolean; hasTab: boolean; minLength: number } {
	let hasSpace = false;
	let hasTab = false;
	let minLength = Number.POSITIVE_INFINITY;
	for (const line of lines) {
		if (!line.trim()) continue;
		const ws = leadingWhitespace(line);
		if (ws.includes(" ")) hasSpace = true;
		if (ws.includes("\t")) hasTab = true;
		if (ws.length < minLength) minLength = ws.length;
	}
	return { hasSpace, hasTab, minLength: Number.isFinite(minLength) ? minLength : 0 };
}

function gcd(a: number, b: number): number {
	let x = Math.abs(a);
	let y = Math.abs(b);
	while (y !== 0) {
		const next = x % y;
		x = y;
		y = next;
	}
	return x;
}

function inferIndentUnit(lines: readonly string[], baseLength: number): number | undefined {
	let unit = 0;
	for (const line of lines) {
		if (!line.trim()) continue;
		const diff = Math.abs(leadingWhitespace(line).length - baseLength);
		if (diff > 0) unit = unit === 0 ? diff : gcd(unit, diff);
	}
	return unit > 0 ? unit : undefined;
}

export function reindentReplacement(
	matchedText: string,
	oldText: string,
	newText: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: "mixed_indent" } {
	if (newText === "") return { ok: true, text: "" };
	const matchedParts = splitLines(matchedText);
	const oldParts = splitLines(oldText);
	const newParts = splitLines(newText);
	const trailingSuffix =
		oldParts.trailingNewline === newParts.trailingNewline
			? matchedParts.trailingNewline
				? "\n"
				: ""
			: newParts.trailingNewline
				? "\n"
				: "";
	const fileStats = analyzeIndent(matchedParts.lines);
	const oldStats = analyzeIndent(oldParts.lines);
	const newStats = analyzeIndent(newParts.lines);
	if (
		(fileStats.hasSpace && fileStats.hasTab) ||
		(oldStats.hasSpace && oldStats.hasTab) ||
		(newStats.hasSpace && newStats.hasTab)
	) {
		return { ok: false, reason: "mixed_indent" };
	}
	if ((oldStats.hasSpace && newStats.hasTab) || (oldStats.hasTab && newStats.hasSpace)) {
		return { ok: false, reason: "mixed_indent" };
	}
	const fileChar = fileStats.hasTab ? "\t" : fileStats.hasSpace ? " " : undefined;
	const editChar =
		oldStats.hasTab || newStats.hasTab ? "\t" : oldStats.hasSpace || newStats.hasSpace ? " " : undefined;

	if (!fileChar || !editChar || fileChar === editChar) {
		const ch = fileChar ?? editChar ?? " ";
		const delta = fileStats.minLength - oldStats.minLength;
		const out = newParts.lines.map((line) => {
			if (!line.trim()) return "";
			const wsLen = leadingWhitespace(line).length;
			return `${ch.repeat(Math.max(0, wsLen + delta))}${line.slice(wsLen)}`;
		});
		return { ok: true, text: out.join("\n") + trailingSuffix };
	}

	const fileUnit =
		fileChar === "\t"
			? 1
			: (inferIndentUnit(matchedParts.lines, fileStats.minLength) ??
				(fileStats.minLength > 0 && fileStats.minLength <= 8 ? fileStats.minLength : 2));
	const inferredEditUnit =
		editChar === "\t"
			? 1
			: (inferIndentUnit(oldParts.lines, oldStats.minLength) ??
				inferIndentUnit(newParts.lines, oldStats.minLength) ??
				(oldStats.minLength > 0 && oldStats.minLength <= 8 ? oldStats.minLength : 2));
	if (editChar === " " && inferredEditUnit < 2) {
		return { ok: false, reason: "mixed_indent" };
	}

	const out: string[] = [];
	for (const line of newParts.lines) {
		if (!line.trim()) {
			out.push("");
			continue;
		}
		const wsLen = leadingWhitespace(line).length;
		const rel = wsLen - oldStats.minLength;
		if (rel % inferredEditUnit !== 0) return { ok: false, reason: "mixed_indent" };
		const targetCount = Math.max(0, fileStats.minLength + (rel / inferredEditUnit) * fileUnit);
		out.push(`${fileChar.repeat(targetCount)}${line.slice(wsLen)}`);
	}
	return { ok: true, text: out.join("\n") + trailingSuffix };
}
