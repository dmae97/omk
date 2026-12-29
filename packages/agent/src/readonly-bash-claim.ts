/**
 * Browser-safe, fail-closed classifier for read-only bash commands eligible for
 * non-exclusive workspace read claims under `dag-v2` (`OMK_BASH_READONLY_CLAIMS=1`).
 *
 * Any shell metacharacter capable of redirection, expansion, chaining, subshell
 * execution, backgrounding, or parent/absolute path escape immediately fails
 * closed (returns `false`), keeping the command `{ kind: "exclusive" }`.
 */

const MAX_COMMAND_LENGTH = 1024;
const UNSAFE_SHELL_SYNTAX = /[\0\r\n<>`;&(){}$]|\\$/u;
const PARENT_SEGMENT_PATTERN = /(?:^|[/\\])\.\.(?:$|[/\\])/u;
const ASSIGNED_EXTERNAL_PATH = /=(?:\/|~|[A-Za-z]:|\.\.(?:$|[/\\]))/u;

const SIMPLE_READONLY_COMMANDS = new Set([
	"cat",
	"head",
	"tail",
	"wc",
	"ls",
	"pwd",
	"stat",
	"file",
	"which",
	"type",
	"dirname",
	"basename",
	"realpath",
	"readlink",
	"grep",
	"rg",
	"ag",
	"fd",
	"tree",
	"diff",
	"cmp",
	"sort",
	"cut",
	"tr",
	"uname",
	"id",
	"whoami",
	"printenv",
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"ls-files",
	"ls-tree",
	"blame",
	"describe",
	"shortlog",
]);

const GIT_MUTATING_FLAGS = new Set([
	"-c",
	"-d",
	"-D",
	"-m",
	"-M",
	"-f",
	"--force",
	"--delete",
	"--move",
	"--copy",
	"--set-upstream-to",
	"--unset-upstream",
	"--edit-description",
	"-o",
	"--output",
	"--write",
	"--ext-diff",
]);

const VERSION_ONLY_COMMANDS = new Set(["node", "npm", "npx", "rustc", "cargo", "python", "python3", "go", "git", "rg"]);

function splitSimpleTokens(segment: string): string[] | null {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (quote !== null) {
			if (ch === "\\" && quote === '"') {
				if (i + 1 >= segment.length) return null;
				current += segment[++i];
			} else if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= segment.length) return null;
			current += segment[++i];
			continue;
		}
		if (ch === " " || ch === "\t") {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (quote !== null) return null;
	if (current.length > 0) tokens.push(current);
	return tokens;
}

function splitUnquotedPipes(command: string): string[] | null {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote !== null) {
			if (ch === "\\" && quote === '"') {
				if (i + 1 >= command.length) return null;
				current += ch + command[++i];
				continue;
			}
			if (ch === quote) quote = null;
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "|") {
			if (command[i + 1] === "|") return null;
			segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (quote !== null) return null;
	segments.push(current.trim());
	return segments.every((s) => s.length > 0) ? segments : null;
}

function escapesWorkspace(arg: string): boolean {
	return (
		arg.startsWith("/") ||
		arg.startsWith("~") ||
		/^[A-Za-z]:/.test(arg) ||
		PARENT_SEGMENT_PATTERN.test(arg) ||
		ASSIGNED_EXTERNAL_PATH.test(arg)
	);
}

const SHORT_CLUSTER = /^-[A-Za-z][A-Za-z0-9]*$/;
const PYTHON_COMMANDS: ReadonlySet<string> = new Set(["python", "python3"]);
const hasClusterFlag = (arg: string, re: RegExp): boolean => SHORT_CLUSTER.test(arg) && re.test(arg.slice(1));

/** GNU tools accept any unambiguous prefix of a long option, so `--outp=x` is `--output=x`. */
function abbreviates(arg: string, options: readonly string[]): boolean {
	const name = arg.split("=", 1)[0];
	return name.length > 2 && name.startsWith("--") && options.some((option) => option.startsWith(name));
}

const UNSAFE_LONG_OPTIONS = ["--output", "--in-place", "--write", "--delete", "--compress-program"];

function hasUnsafeSimpleFlag(cmd: string, arg: string): boolean {
	if (
		abbreviates(arg, UNSAFE_LONG_OPTIONS) ||
		arg === "-exec" ||
		arg === "-execdir" ||
		arg === "--exec" ||
		arg.startsWith("--exec") ||
		arg === "--pre" ||
		arg.startsWith("--pre")
	) {
		return true;
	}
	if ((cmd === "sort" || cmd === "tree") && (arg.startsWith("-o") || hasClusterFlag(arg, /o/))) return true;
	// `tree -R` writes 00Tree.html files and `file -C` writes a compiled magic file.
	if (cmd === "tree" && hasClusterFlag(arg, /R/)) return true;
	if (cmd === "file" && (hasClusterFlag(arg, /C/) || abbreviates(arg, ["--compile"]))) return true;
	if (cmd === "fd" && (arg.startsWith("-x") || arg.startsWith("-X") || hasClusterFlag(arg, /[xX]/))) return true;
	if (
		cmd === "tail" &&
		(arg.startsWith("-f") || arg.startsWith("-F") || abbreviates(arg, ["--follow"]) || hasClusterFlag(arg, /[fF]/))
	) {
		return true;
	}
	return false;
}

function isReadOnlyGit(args: readonly string[]): boolean {
	let idx = 0;
	while (idx < args.length && args[idx] === "--no-pager") idx += 1;
	const sub = args[idx];
	if (!sub || sub.startsWith("-")) return false;
	const rest = args.slice(idx + 1);
	if (
		rest.some(
			(arg) =>
				GIT_MUTATING_FLAGS.has(arg) ||
				arg.startsWith("-o") ||
				arg.startsWith("--output=") ||
				arg.startsWith("--config") ||
				escapesWorkspace(arg),
		)
	) {
		return false;
	}
	if (GIT_READONLY_SUBCOMMANDS.has(sub)) return true;
	if (sub === "branch") {
		return rest.every(
			(arg) => arg === "-a" || arg === "-r" || arg === "-v" || arg === "--list" || arg === "--show-current",
		);
	}
	if (sub === "tag") {
		if (rest.length === 0) return true;
		return (rest[0] === "-l" || rest[0] === "--list") && rest.slice(1).every((arg) => !arg.startsWith("-"));
	}
	return false;
}

function isReadOnlySegment(segment: string): boolean {
	const tokens = splitSimpleTokens(segment);
	if (!tokens || tokens.length === 0) return false;
	const [cmd, ...args] = tokens;
	if (cmd.includes("/") || cmd.includes("=")) return false;

	if (args.length === 1 && VERSION_ONLY_COMMANDS.has(cmd)) {
		if (PYTHON_COMMANDS.has(cmd)) {
			if (args[0] === "--version" || args[0] === "-V") return true;
			return false;
		}
		if (args[0] === "--version" || args[0] === "-v" || args[0] === "version") return true;
	}
	if (cmd === "git") return isReadOnlyGit(args);
	if (cmd === "uniq") {
		// `uniq` accepts an optional output file as a 2nd positional arg; allow flags-only pipe usage.
		return args.every((arg) => arg.startsWith("-") && !escapesWorkspace(arg));
	}
	if (!SIMPLE_READONLY_COMMANDS.has(cmd)) return false;
	return args.every((arg) => !escapesWorkspace(arg) && !hasUnsafeSimpleFlag(cmd, arg));
}

/**
 * Returns `true` only when `command` is proven to consist solely of workspace-scoped
 * read-only inspection commands (optionally joined by simple pipes). Fails closed otherwise.
 */
export function isReadOnlyBashCommand(command: unknown): boolean {
	if (typeof command !== "string") return false;
	const trimmed = command.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_COMMAND_LENGTH) return false;
	if (UNSAFE_SHELL_SYNTAX.test(trimmed)) return false;
	const segments = splitUnquotedPipes(trimmed);
	if (!segments || segments.length === 0) return false;
	return segments.every(isReadOnlySegment);
}
