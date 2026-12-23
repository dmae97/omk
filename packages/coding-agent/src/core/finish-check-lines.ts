/**
 * The report lines a check turn asks for: `REQ <n>: PASS|FAIL - …`, `VERIFY <n>: …`, `TODO <n>: …` and
 * `VERDICT: PASS|FAIL`. The asked-for form may sit inside markdown (indent, quote, bullet or list number,
 * emphasis, code ticks); other spellings, such as `PASSED` or `REQ 1 - PASS`, are not read.
 */

// What may precede a label on its line. No two alternatives can start with the same character.
const LEAD = String.raw`(?:[^\S\r\n\u2028\u2029]|[>*_\x60-]|\d+[.)][ \t])*`;
const MARK = String.raw`[*_\x60]*`;
const STATUS = "(PASS|FAIL)(?![A-Za-z0-9]|_[A-Za-z0-9])";

export type ReportLabel = "REQ" | "VERIFY" | "TODO";

const numbered = (label: ReportLabel) =>
	new RegExp(`^${LEAD}${label}${MARK}\\s+${MARK}(\\d+)${MARK}\\s*:[\\s*_\\x60]*${STATUS}`, "gim");
const NUMBERED: Record<ReportLabel, RegExp> = {
	REQ: numbered("REQ"),
	VERIFY: numbered("VERIFY"),
	TODO: numbered("TODO"),
};
const VERDICT = new RegExp(`^${LEAD}VERDICT${MARK}\\s*:[\\s*_\\x60]*${STATUS}`, "gim");
const VERIFIER_LINE = new RegExp(`^${LEAD}(?:VERIFY${MARK}\\s+${MARK}\\d+|VERDICT)${MARK}\\s*:`, "im");
const REPORT_START = new RegExp(`${LEAD}(?:REQ|VERIFY|TODO|VERDICT)\\b`, "iy");
// From the status to its value: closing emphasis, then an optional separator that may end the line.
const SEPARATOR = /(?:\s|[*\x60]|_(?![A-Za-z0-9]))*(?:[-–—:]\s*)?/y;
const REST_OF_LINE = /.*/y;

export interface ReportLine {
	readonly id: number;
	readonly status: "pass" | "fail";
	readonly value: string | undefined;
}

/** The text after the status; one found on a later line is not taken when that line is a report itself. */
function valueAfter(text: string, from: number): string | undefined {
	SEPARATOR.lastIndex = from;
	SEPARATOR.test(text);
	const start = SEPARATOR.lastIndex;
	if (text.slice(from, start).includes("\n")) {
		REPORT_START.lastIndex = text.lastIndexOf("\n", start - 1) + 1;
		if (REPORT_START.test(text)) return undefined;
	}
	REST_OF_LINE.lastIndex = start;
	const rest = REST_OF_LINE.exec(text)?.[0] ?? "";
	return rest.replace(/(?<![*\x60])[*\x60]+$/, "").trim() || undefined;
}

const toStatus = (word: string): "pass" | "fail" => (word.toUpperCase() === "PASS" ? "pass" : "fail");

export function readReportLines(text: string, label: ReportLabel): ReportLine[] {
	return Array.from(text.matchAll(NUMBERED[label]), (match) => ({
		id: Number(match[1]),
		status: toStatus(match[2]),
		value: valueAfter(text, match.index + match[0].length),
	}));
}

export function hasReportLines(text: string, label: ReportLabel): boolean {
	return text.search(NUMBERED[label]) !== -1;
}

/** The last `VERDICT: PASS|FAIL` line. */
export function readVerdict(text: string): "pass" | "fail" | undefined {
	const word = Array.from(text.matchAll(VERDICT)).at(-1)?.[1];
	return word === undefined ? undefined : toStatus(word);
}

/** Whether `text` has a spec 032 `VERIFY n:` or `VERDICT:` line. */
export function hasVerifyReplyLines(text: string): boolean {
	return VERIFIER_LINE.test(text);
}
