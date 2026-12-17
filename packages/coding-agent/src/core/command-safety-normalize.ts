const TRANSPARENT_WRAPPERS = new Set(["command", "nohup", "nice", "stdbuf", "timeout", "exec"]);
const NICE_VALUE_FLAGS = new Set(["-n", "--adjustment"]);
const STDBUF_VALUE_FLAGS = new Set(["-i", "-o", "-e", "--input", "--output", "--error"]);
const TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"]);
const DURATION_RE = /^\d+(?:\.\d+)?[smhd]?$/i;
const LOADER_ENV_RE = /^(?:LD_PRELOAD|DYLD_INSERT_LIBRARIES|COR_PROFILER|CORECLR_PROFILER|DOTNET_STARTUP_HOOKS)=/i;

/** Lowercase basename of an executable token, stripping leading `/` or `\` paths. */
export function executableBasename(token: string | undefined): string | undefined {
	if (!token) return undefined;
	const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
	return (slash === -1 ? token : token.slice(slash + 1)).toLowerCase();
}

/** Strip balanced outer subshell `(...)` or brace group `{ ...; }` wrappers. */
export function unwrapShellGrouping(segment: string): string {
	let current = segment.trim();
	for (let depth = 0; depth < 6; depth += 1) {
		if (current.startsWith("(") && current.endsWith(")")) {
			let balance = 0;
			let wrapsAll = true;
			for (let i = 0; i < current.length; i += 1) {
				if (current[i] === "(") balance += 1;
				else if (current[i] === ")") balance -= 1;
				if (balance === 0 && i < current.length - 1) {
					wrapsAll = false;
					break;
				}
			}
			if (wrapsAll && balance === 0) {
				current = current.slice(1, -1).trim();
				continue;
			}
		}
		if (current.startsWith("{") && current.endsWith("}")) {
			const inner = current.slice(1, -1).trim();
			current = inner.endsWith(";") ? inner.slice(0, -1).trim() : inner;
			continue;
		}
		break;
	}
	return current;
}

/** Skip transparent command wrappers (`command`, `nohup`, `nice`, `stdbuf`, `timeout`, `exec`). */
export function skipTransparentWrappers(tokens: readonly string[], startIndex: number): number {
	let index = startIndex;
	while (index < tokens.length) {
		const cmd = executableBasename(tokens[index]);
		if (!cmd || !TRANSPARENT_WRAPPERS.has(cmd)) break;
		index += 1;
		while (index < tokens.length && tokens[index]?.startsWith("-")) {
			const opt = tokens[index];
			index += 1;
			if (opt === "--") break;
			if (
				!opt.includes("=") &&
				((cmd === "nice" && NICE_VALUE_FLAGS.has(opt)) ||
					(cmd === "stdbuf" && STDBUF_VALUE_FLAGS.has(opt)) ||
					(cmd === "timeout" && TIMEOUT_VALUE_FLAGS.has(opt)))
			) {
				index += 1;
			}
		}
		if (cmd === "timeout" && index < tokens.length && DURATION_RE.test(tokens[index] ?? "")) {
			index += 1;
		}
	}
	return index;
}

/** Detect loader injection env prefix (`LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, Windows CLR hooks). */
export function hasLoaderInjectionPrefix(tokens: readonly string[]): boolean {
	for (const token of tokens) {
		if (LOADER_ENV_RE.test(token)) return true;
		if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) && executableBasename(token) !== "env") break;
	}
	return false;
}

/** Drop leading xargs options (and their values) to expose the wrapped command. */
export function stripXargsOptions(args: readonly string[], optionsWithValue: ReadonlySet<string>): string[] {
	let index = 0;
	while (index < args.length) {
		const token = args[index];
		if (!token.startsWith("-") || token === "-") break;
		index += 1;
		if (token === "--") break;
		if (!token.includes("=") && optionsWithValue.has(token)) index += 1;
	}
	return args.slice(index);
}

/** Extract every `find ... -exec|-execdir|-ok|-okdir <cmd> {} ;|+` clause. */
export function extractAllFindExecs(tokens: readonly string[]): string[][] {
	const results: string[][] = [];
	for (let index = 1; index < tokens.length; index += 1) {
		const token = tokens[index].toLowerCase();
		if (token !== "-exec" && token !== "-execdir" && token !== "-ok" && token !== "-okdir") continue;
		const collected: string[] = [];
		let inner = index + 1;
		for (; inner < tokens.length; inner += 1) {
			const piece = tokens[inner];
			if (piece === ";" || piece === "\\;" || piece === "+") break;
			if (piece === "{}") continue;
			collected.push(piece);
		}
		if (collected.length > 0) results.push(collected);
		index = inner;
	}
	return results;
}

/** Extract the first `find ... -exec <cmd> {} ;|+` clause, if present. */
export function extractFindExec(tokens: readonly string[]): string[] | null {
	return extractAllFindExecs(tokens)[0] ?? null;
}

/** Locate the inline program string for an interpreter invocation (`-c`, `-e`, `--eval=...`, attached forms). */
export function extractInterpreterInlineProgram(tokens: readonly string[], flags: readonly string[]): string | null {
	for (let index = 1; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (token === "--" || !token.startsWith("-")) return null;
		const lower = token.toLowerCase();
		if (flags.includes(token) || flags.includes(lower)) return index + 1 < tokens.length ? tokens[index + 1] : null;
		for (const flag of flags) {
			const lowerFlag = flag.toLowerCase();
			if (lower.startsWith(`${lowerFlag}=`)) return token.slice(flag.length + 1);
			if (flag.length === 2 && lower.startsWith(lowerFlag) && token.length > 2) return token.slice(2);
		}
	}
	return null;
}
