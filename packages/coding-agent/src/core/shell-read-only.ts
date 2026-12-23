import { shellStages } from "./shell-search-no-match.ts";

/** Programs that only read or search, whatever their arguments. */
const READERS: ReadonlySet<string> = new Set(
	"rg grep egrep fgrep cat head tail ls wc tree stat file diff jq cut uniq cd echo pwd".split(" "),
);
const GIT_READS: ReadonlySet<string> = new Set("log show diff status grep blame ls-files rev-parse".split(" "));
const QUOTED_RE = /'[^']*'|"(?:[^"\\]|\\.)*"/g;
const DISCARDED_OUTPUT_RE = /(?:\d|&)?>{1,2}\s*(?:\/dev\/null\b|&\d)/g;

function stageOnlyReads(words: readonly string[]): boolean {
	const [program = "", ...args] = words.filter((word) => !/^[A-Za-z_]\w*=/.test(word));
	const name = program.slice(program.lastIndexOf("/") + 1);
	if (name === "sed") return args.some((a) => /^-\w*n/.test(a)) && !args.some((a) => /^(-\w*i|--in-place)/.test(a));
	if (name === "find") return !args.some((a) => /^-(delete|exec|ok|fprint|fls)/.test(a));
	if (name === "sort") return !args.some((a) => /^(-\w*o|--output)/.test(a));
	// `-C <dir>` and `-c <key=value>` take a value that is not the subcommand.
	if (name === "git")
		return GIT_READS.has(args.find((a, i) => !/^(-|$)/.test(a) && !/^-c$/i.test(args[i - 1] ?? "")) ?? "");
	if (name === "xargs") {
		const command = args.findIndex((a) => !/^(-|\{\}$|\d+$)/.test(a));
		return command >= 0 && stageOnlyReads(args.slice(command));
	}
	return READERS.has(name);
}

/**
 * Whether a bash command only reads or searches. Its arguments are then the question asked, so two
 * such commands with different arguments are two questions, not one approach tried twice.
 */
export function isReadOnlyCommand(command: string): boolean {
	const unquoted = command.replace(QUOTED_RE, "''").replace(DISCARDED_OUTPUT_RE, "");
	if (/[>`]|\$\(/.test(unquoted)) return false;
	return shellStages(unquoted).every((stage) => stageOnlyReads(stage.split(/\s+/)));
}
