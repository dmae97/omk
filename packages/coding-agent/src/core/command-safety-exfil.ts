export interface BlockVerdict {
	risk: "block";
	rule: string;
	reason: string;
}

const FETCHERS = new Set(["curl", "wget", "iwr", "irm", "invoke-webrequest", "invoke-restmethod"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "powershell", "powershell.exe", "pwsh", "pwsh.exe"]);
const REMOTE_EXEC_SINKS = new Set([
	...SHELLS,
	"python",
	"python2",
	"python3",
	"node",
	"perl",
	"ruby",
	"php",
	"iex",
	"invoke-expression",
	"cmd",
	"cmd.exe",
]);
const SOURCE_SHELLS = new Set([...SHELLS, "source", "."]);
const RAW_SINKS = new Set(["nc", "ncat", "netcat", "socat", "scp", "sftp", "ftp"]);
const PRIV = new Set(["sudo", "su", "doas", "pkexec"]);
const PRIV_VAL = new Set(["-C", "-g", "-h", "-p", "-T", "-u", "--user", "--group", "--host", "--prompt"]);
const BLOCK_DEV_RE =
	/^\/dev\/(?:sd[a-z][a-z0-9]*|hd[a-z][a-z0-9]*|vd[a-z][a-z0-9]*|xvd[a-z][a-z0-9]*|nvme\d+[a-z0-9]*|mmcblk\d+(?:p\d+)?|disk\d+(?:s\d+)?|rdisk\d+(?:s\d+)?|loop\d+(?:p\d+)?|md\d+(?:p\d+)?|dm-\d+|mapper\/\S+)$/i;
const CRED_PATH_RE =
	/(?:^|[/\s\\])(?:\.ssh(?:[/\\]|$)|\.aws(?:[/\\]|$)|\.gnupg(?:[/\\]|$))|(?:^|[/\\])(?:id_(?:rsa|ed25519)(?!\.pub)(?:$|[/\\])|\.env(?:\.(?!example$|sample$|template$)[a-z0-9_.-]+)?$|[a-z0-9_.-]*credentials(?:\.[a-z0-9]+)?$)|\.(?:pem|key)$/i;
const CURL_UP_RE = /^(?:-[fsSLkivn]*[dFT]|--(?:data(?:-[a-z]+)?|form(?:-string)?|upload-file|json)(?:=|$))/;
const WGET_POST_RE = /^--(?:post|body)(?:-[a-z]+)?(?:=|$)/i;
const RSYNC_REMOTE_RE = /^(?:rsync:\/\/|[a-z0-9._-]+(?:@[a-z0-9._-]+)?:)/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const TOKEN_RE = /(?:\\.|'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|[^\s<>'"])+/g;
const UNQUOTE_RE = /'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g;
const STRIP_QUOTED_RE = /'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|\\./g;
const REDIRECT_DEV_RE = /(?:\d+|&)?>>?\|?\s*(\/dev\/[^\s;|&)'"]+)/g;
const CLAUSE_CHUNK_RE = /'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|`[^`]*`|\\.|&&|\|\||\|&|[|;\n\r()]|[^'"\\`|;&\n\r()]+/g;
const PROC_SUB_FETCH_RE = /<\(\s*(?:(?:sudo|doas|env)\s+)*(?:\/[\w./-]*\/)?(?:curl|wget)\b/i;
const PWSH_ENCODED_FLAG_RE =
	/^-(?:e|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i;
const WIN_DRIVE_ROOT_RE = /^(?:[a-z]:(?:[\\/]?|[\\/]?[*?.]+)|[\\/]\*?)$/i;

const block = (rule: string, reason: string): BlockVerdict => ({ risk: "block", rule, reason });
const baseCmd = (t: string | undefined): string => {
	if (!t) return "";
	const slash = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
	return (slash === -1 ? t : t.slice(slash + 1)).toLowerCase();
};
const stripQuoted = (text: string): string => text.replace(STRIP_QUOTED_RE, " ");
const tokenize = (stage: string): string[] =>
	(stage.match(TOKEN_RE) ?? []).map((tok) => tok.replace(UNQUOTE_RE, (_, s, d, e) => s ?? d ?? e ?? ""));

function splitPipelineClauses(command: string): string[][] {
	const clauses: string[][] = [];
	let stages: string[] = [];
	let cur = "";
	let depth = 0;
	const endStage = () => {
		if (cur.trim()) stages.push(cur.trim());
		cur = "";
	};
	const endClause = () => {
		endStage();
		if (stages.length) clauses.push(stages);
		stages = [];
	};
	for (const chunk of command.match(CLAUSE_CHUNK_RE) ?? []) {
		if (chunk === "(") depth += 1;
		else if (chunk === ")" && depth > 0) depth -= 1;
		if (depth === 0 && (chunk === ";" || chunk === "\n" || chunk === "\r" || chunk === "&&" || chunk === "||")) {
			endClause();
		} else if (depth === 0 && (chunk === "|" || chunk === "|&")) {
			endStage();
		} else {
			cur += chunk;
		}
	}
	endClause();
	return clauses;
}

function stripPrefix(tokens: readonly string[]): string[] {
	let i = 0;
	while (i < tokens.length) {
		if (ENV_ASSIGN_RE.test(tokens[i])) i += 1;
		else if (PRIV.has(baseCmd(tokens[i]))) {
			i += 1;
			while (i < tokens.length && tokens[i].startsWith("-")) {
				const opt = tokens[i++];
				if (opt === "--") break;
				if (!opt.includes("=") && PRIV_VAL.has(opt)) i += 1;
			}
		} else if (baseCmd(tokens[i]) === "env") {
			let j = i + 1;
			while (j < tokens.length && (ENV_ASSIGN_RE.test(tokens[j]) || tokens[j].startsWith("-"))) j += 1;
			if (j < tokens.length) i = j;
			else break;
		} else break;
	}
	return tokens.slice(i);
}

function classifyWindowsDestructive(cmd: string, args: readonly string[]): BlockVerdict | null {
	if (cmd === "diskpart" || cmd === "diskpart.exe") {
		return block("fs.windows_destructive", "diskpart modifies disk partitions and is blocked.");
	}
	if ((cmd === "format" || cmd === "format.com") && args.some((a) => /^[a-z]:$/i.test(a))) {
		return block("fs.windows_destructive", "Formatting a Windows drive is blocked.");
	}
	if (
		(cmd === "powershell" || cmd === "powershell.exe" || cmd === "pwsh" || cmd === "pwsh.exe") &&
		args.some((a) => PWSH_ENCODED_FLAG_RE.test(a))
	) {
		return block("shell.encoded_command", "PowerShell -EncodedCommand obscures executable payloads and is blocked.");
	}
	const lowerArgs = args.map((a) => a.toLowerCase());
	if ((cmd === "rd" || cmd === "rmdir" || cmd === "del" || cmd === "erase") && lowerArgs.includes("/s")) {
		if (args.some((a) => !a.startsWith("/") && WIN_DRIVE_ROOT_RE.test(a))) {
			return block("fs.windows_destructive", `Recursive ${cmd} targeting a Windows drive root is blocked.`);
		}
	}
	if ((cmd === "remove-item" || cmd === "ri") && lowerArgs.some((a) => a === "-recurse" || a === "-r")) {
		if (args.some((a) => !a.startsWith("-") && WIN_DRIVE_ROOT_RE.test(a))) {
			return block("fs.windows_destructive", "Recursive Remove-Item targeting a Windows drive root is blocked.");
		}
	}
	return null;
}

function isEnvDump(cmd: string, args: readonly string[]): boolean {
	if (cmd === "printenv") return true;
	if (cmd === "env") return !args.includes("-i") && !args.includes("--ignore-environment");
	if (cmd === "compgen") return args.some((a) => /^-[a-z]*e/.test(a));
	if (cmd === "declare" || cmd === "typeset")
		return args.some((a) => /^-[a-z]*x/i.test(a)) && !args.some((a) => a.includes("="));
	return cmd === "export" && !args.some((a) => a.includes("="));
}

function hasCredArg(args: readonly string[]): boolean {
	return args.some((raw) => {
		const attached = raw.startsWith("-") ? /^-[fsSLkivn]*[dFT](.+)$/.exec(raw)?.[1] : undefined;
		const val = attached ?? (raw.startsWith("-") && !raw.includes("=") ? "" : raw);
		if (!val) return false;
		const eq = val.indexOf("=");
		return CRED_PATH_RE.test((eq === -1 ? val : val.slice(eq + 1)).replace(/^[@<]+/, ""));
	});
}

function isNetSink(cmd: string, args: readonly string[]): boolean {
	if (RAW_SINKS.has(cmd)) return true;
	if (cmd === "curl") return args.some((a) => CURL_UP_RE.test(a));
	if (cmd === "wget") return args.some((a) => WGET_POST_RE.test(a));
	return cmd === "rsync" && args.some((a) => !a.startsWith("-") && RSYNC_REMOTE_RE.test(a));
}

export function classifyShellExfilOrPipe(command: string, substitutions: readonly string[] = []): BlockVerdict | null {
	let hasCred = false;
	let hasSink = /\/dev\/(?:tcp|udp)\//.test(stripQuoted(command));

	const inspect = (stage: string): { cmd: string; verdict: BlockVerdict | null } => {
		const [head, ...args] = stripPrefix(tokenize(stage));
		const cmd = baseCmd(head);
		const unquoted = stripQuoted(stage);
		const winVerdict = classifyWindowsDestructive(cmd, args);
		if (winVerdict) return { cmd, verdict: winVerdict };
		if (cmd === "wipefs")
			return { cmd, verdict: block("fs.block_device_destroy", "wipefs erases block-device signatures.") };
		if (cmd === "shred" && args.some((a) => !a.startsWith("-") && a.startsWith("/dev/")))
			return { cmd, verdict: block("fs.block_device_destroy", "shred overwrites a /dev device path.") };
		if (cmd === "tee" && args.some((a) => !a.startsWith("-") && BLOCK_DEV_RE.test(a)))
			return { cmd, verdict: block("fs.block_device_destroy", "tee writes directly to a block device.") };
		for (const match of unquoted.matchAll(REDIRECT_DEV_RE)) {
			if (BLOCK_DEV_RE.test(match[1]))
				return { cmd, verdict: block("fs.block_device_destroy", "Direct redirection overwrites a block device.") };
		}
		if (SOURCE_SHELLS.has(cmd) && PROC_SUB_FETCH_RE.test(unquoted))
			return { cmd, verdict: block("shell.pipe_to_shell", "Executing remote download in a shell is blocked.") };
		if (isEnvDump(cmd, args) || hasCredArg(args)) hasCred = true;
		if (isNetSink(cmd, args)) hasSink = true;
		return { cmd, verdict: null };
	};

	for (const pipeline of splitPipelineClauses(command)) {
		let sawFetcher = false;
		let sawBase64Decode = false;
		for (const stage of pipeline) {
			const res = inspect(stage);
			if (res.verdict) return res.verdict;
			if (sawFetcher && REMOTE_EXEC_SINKS.has(res.cmd))
				return block(
					"shell.pipe_to_shell",
					"Piping remote download output directly into a shell or interpreter is blocked.",
				);
			if (sawBase64Decode && REMOTE_EXEC_SINKS.has(res.cmd))
				return block(
					"shell.encoded_pipe_to_shell",
					"Piping base64-decoded payload directly into a shell or interpreter is blocked.",
				);
			if (FETCHERS.has(res.cmd)) sawFetcher = true;
			if (res.cmd === "base64" && /(?:^|\s)(?:-[a-z]*d|--decode)(?=\s|$)/i.test(stripQuoted(stage)))
				sawBase64Decode = true;
		}
	}
	for (const sub of substitutions) {
		for (const stage of splitPipelineClauses(sub).flat()) {
			const res = inspect(stage);
			if (res.verdict) return res.verdict;
		}
	}
	return hasCred && hasSink
		? block("secret.exfiltration", "Combining credential material with a network sink is blocked.")
		: null;
}
