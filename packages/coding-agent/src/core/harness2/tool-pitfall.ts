/**
 * What a tool result says about the environment it ran in.
 *
 * Only facts that still hold in the next session count: what a policy refuses, what is not installed,
 * what a tool cannot do at all. Failing tests, type errors, missing files, timeouts and cancelled
 * calls describe the current work, so they teach nothing here.
 *
 * Tool output is untrusted and these facts later reach the system prompt. A fact therefore holds a
 * reason from a closed list and a bare identifier, never text copied from the output.
 */

import { stripAnsi } from "../../utils/ansi.ts";
import { executableBasename, skipTransparentWrappers } from "../command-safety-normalize.ts";
import { shellStages } from "../shell-search-no-match.ts";

/** Every reason, in the order the note lists them, with the only subjects it may carry. */
const SUBJECT_RES = {
	refused: /^[A-Za-z0-9_][\w.+-]{0,63}(?: --?[A-Za-z][\w-]{0,39})?$/,
	"not-installed": /^[A-Za-z0-9_][\w.+-]{0,63}$/,
	"outside-root": /^$/,
	"variable-program": /^$/,
	redirect: /^$/,
	"long-command": /^\d{1,9}$/,
} as const;
const TOOL_NAME_RE = /^[\w-]{1,64}$/;

export type PitfallReason = keyof typeof SUBJECT_RES;
export const PITFALL_REASONS = Object.keys(SUBJECT_RES) as readonly PitfallReason[];

export interface ToolPitfall {
	readonly tool: string;
	readonly reason: PitfallReason;
	/** A program, `program -option` or a number. Empty when the reason says everything. */
	readonly subject: string;
}

export type PitfallObservation =
	| ({ readonly kind: "failed"; readonly instead?: string } & ToolPitfall)
	| { readonly kind: "works"; readonly tool: string; readonly subject: string };

export interface ObservedToolResult {
	readonly toolName: string;
	readonly input: unknown;
	readonly text: string;
	readonly isError: boolean;
}

/** Such a report is one short line. Longer lines are data, and skipping them bounds the work. */
const MAX_LINE_CHARS = 400;
/** One call meets a few limits at most. More of them is a log that quotes the message. */
const MAX_FACTS_PER_RESULT = 8;

const OUTSIDE_ROOT_RE = /escapes (?:the )?(?:project|workspace) root/i;
/** Limits of a shell tool as a whole. A group holds the subject, if the reason has one. */
const SHELL_LIMIT_RES: readonly (readonly [PitfallReason, RegExp])[] = [
	["variable-program", /expands to the command name at run time/],
	["redirect", /refuses the redirect into/],
	["long-command", /Command too large \(\d+ bytes, limit (\d+)\)/],
];
const REFUSED_RES: readonly RegExp[] = [
	/'([^'\s]+)' (?:which )?is not in the (?:\w+ )?allowlist(?!.*does not look like a command name)/,
	/'([^'\s]+)' with '(-[^'\s]+)' is blocked/,
];
const EXIT_NOT_FOUND_RE = /Command exited with code 127\s*$/;
const NOT_FOUND_RES: readonly RegExp[] = [
	/^\S+: (?:line )?(?:\d+: )?(?!\d+: )([^\s:]+): (?:command )?not found$/,
	/^\S+: command not found: (\S+)$/,
	/^'([^'\s]+)' is not recognized as an internal or external command/,
];
/** The same report from a shell in another language. */
const LOCALIZED_NOT_FOUND_RE = /^\S*sh: (?:line )?(?:\d+: )?(?!\d+: )([^\s:]+): \S/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_]\w*=/;

export function isToolName(name: string): boolean {
	return TOOL_NAME_RE.test(name);
}

export function isToolPitfall(value: ToolPitfall): boolean {
	return isToolName(value.tool) && SUBJECT_RES[value.reason].test(value.subject);
}

export function isPitfallSubject(subject: string): boolean {
	return Object.values(SUBJECT_RES).some((re) => re.test(subject));
}

interface ShellCall {
	/** Lower case, as the shared command helpers return it. */
	readonly program: string;
	readonly options: readonly string[];
}

/** The programs a shell command runs, without environment assignments and wrappers such as `timeout 60`. */
function shellCalls(command: string): ShellCall[] {
	return shellStages(command).flatMap((stage) => {
		const words = stage.split(/\s+/);
		const first = words.findIndex((word) => !ENV_ASSIGNMENT_RE.test(word));
		if (first < 0) return [];
		const start = skipTransparentWrappers(words, first);
		const program = executableBasename(words[start]);
		return program ? [{ program, options: words.slice(start + 1).filter((word) => word.startsWith("-")) }] : [];
	});
}

/** Every word of a command by its base name, without the variables it assigns. */
function mentionedNames(command: string): Set<string> {
	const words = command.split(/[^\w.+/=-]+/).filter((word) => !ENV_ASSIGNMENT_RE.test(word));
	return new Set(words.map((word) => word.slice(word.lastIndexOf("/") + 1)));
}

function commandOf(input: unknown): string {
	const command = (input as { command?: unknown } | null | undefined)?.command;
	return typeof command === "string" ? command : "";
}

type Finding = readonly [reason: PitfallReason, subject: string];

function* shellFindings(command: string, text: string, isError: boolean): Generator<Finding> {
	for (const [reason, re] of isError ? SHELL_LIMIT_RES : []) {
		const match = re.exec(text.slice(0, MAX_LINE_CHARS));
		if (match) yield [reason, match[1] ?? ""];
	}
	// Any output can quote the messages below. A program counts if this command names it or the shell confirms it.
	const calls = shellCalls(command);
	const names = mentionedNames(command);
	const ran = (program: string): boolean => calls.some((call) => call.program === program.toLowerCase());
	const exitNotFound = isError && EXIT_NOT_FOUND_RE.test(text);
	for (const raw of text.split("\n")) {
		if (raw.length > MAX_LINE_CHARS) continue;
		const line = stripAnsi(raw).trim();
		const missing = NOT_FOUND_RES.map((re) => re.exec(line)?.[1]).find(Boolean);
		if (missing && (exitNotFound || ran(missing))) yield ["not-installed", missing];
		if (!isError) continue;
		const unreadable = exitNotFound ? LOCALIZED_NOT_FOUND_RE.exec(line)?.[1] : undefined;
		if (unreadable && ran(unreadable)) yield ["not-installed", unreadable];
		const refusal = REFUSED_RES.map((re) => re.exec(line)).find(Boolean);
		if (refusal && names.has(refusal[1])) yield ["refused", refusal.slice(1).join(" ")];
	}
}

/** The environment facts one tool result proves. Usually none. */
export function observeToolResult({ toolName: tool, input, text, isError }: ObservedToolResult): PitfallObservation[] {
	// Almost every result ends here: the call worked, and no shell complained behind a pipe.
	if (!isError && !text.includes("not found")) return [];
	const command = commandOf(input);
	if (!command) {
		const outside = isError && OUTSIDE_ROOT_RE.test(text.slice(0, MAX_LINE_CHARS)) && isToolName(tool);
		return outside ? [{ kind: "failed", tool, reason: "outside-root", subject: "" }] : [];
	}
	const found = new Map<string, PitfallObservation>();
	for (const [reason, subject] of shellFindings(command, text, isError)) {
		if (isToolPitfall({ tool, reason, subject })) {
			found.set(`${reason} ${subject}`, { kind: "failed", tool, reason, subject });
		}
		if (found.size >= MAX_FACTS_PER_RESULT) break;
	}
	return [...found.values()];
}

/** Known subjects that this successful shell call just proved wrong. */
export function subjectsThatWork(command: string, known: readonly string[]): string[] {
	// Most successful calls touch no known subject; do not parse them.
	const mentioned = known.filter((subject) => subject && command.includes(subject.split(" ")[0]));
	if (mentioned.length === 0) return [];
	const calls = shellCalls(command);
	return mentioned.filter((subject) => {
		const [program, option] = subject.split(" ");
		return calls.some((call) => call.program === program.toLowerCase() && (!option || call.options.includes(option)));
	});
}
