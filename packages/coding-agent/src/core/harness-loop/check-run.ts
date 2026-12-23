import { createHash } from "node:crypto";
import { classifyCommand } from "../phase-classifier.ts";
import { shellStages } from "../shell-search-no-match.ts";

/** One run of a verification command: a test, build, lint or type check. */
export interface CheckRun {
	/** The check without wrappers and redirections; a later run with the same text is the same check. */
	readonly command: string;
	readonly passed: boolean;
	readonly output: string;
}

const MAX_COMMAND_CHARS = 200;
/** Trailing redirections only, so a `>` inside a quoted argument stays. */
const REDIRECTION_RE = /(?:\s+(?:\d?>>?|&>>?)\s*(?:&\d|"[^"]*"|'[^']*'|[^\s"'<>]+))+$/;
const WRAPPER_RE = /^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+|timeout\s+(?:-\S+\s+)*[\d.]+[smhd]?\s+)+/;
const QUOTED_RE = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
/** `test -f x` and `[ -d y ]` probe the file system; they verify nothing. */
const PREDICATE_RE = /^(?:test(?=\s|$)|\[)/;

function bareStage(stage: string): string {
	return stage.replace(REDIRECTION_RE, "").replace(WRAPPER_RE, "").replace(/\s+/g, " ").trim();
}

function isCheck(command: string): boolean {
	// The classifier takes a quoted `>` for a redirection, turning `pytest -k "x > 1"` into an edit.
	const { phase } = classifyCommand(command.replace(QUOTED_RE, (quoted) => quoted.replaceAll(">", "_")));
	return (phase === "verify" || phase === "build") && !PREDICATE_RE.test(command);
}

/**
 * The check a bash command ran, or undefined when its exit status is not a check's:
 * it runs no check, or a later pipe or `;` stage decides the status.
 */
export function checkCommand(command: string): string | undefined {
	// A heredoc body is input rather than more commands, so such a call is judged and named whole.
	const stages = command.includes("<<") ? [command] : shellStages(command).map(bareStage);
	const last = stages.at(-1);
	if (last === undefined || !isCheck(last)) return undefined;
	const name = stages.filter(isCheck).join(" && ").replace(/\s+/g, " ").trim();
	if (name.length <= MAX_COMMAND_CHARS) return name;
	const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
	return `${name.slice(0, MAX_COMMAND_CHARS - 12)}...#${digest}`;
}
