#!/usr/bin/env node
/** Records what Node resolves `!command` config values to. Never imports Rust. Run with `--import tsx`. */
import { readFileSync, writeFileSync } from "node:fs";
import { resolveConfigValueUncached } from "../packages/coding-agent/src/core/resolve-config-value.ts";

const args = process.argv.slice(2);
if (args.length > 1 || args.some((arg) => arg !== "--check")) {
	throw new Error("usage: node --import tsx scripts/record-config-command-fixtures.mjs [--check]");
}
const configs = {
	plain: "!echo key",
	trimmed: "!printf '\\n\\t key \\n\\n'",
	ecmascriptWhitespace: "!printf '\\302\\240\\357\\273\\277key\\302\\240'",
	nextLineIsKept: "!printf 'key\\302\\205'",
	outputIsNotATemplate: "!printf '$HOME $$ !x'",
	innerNewline: "!printf 'a\\nb\\n'",
	shellSyntax: '!X=ab; echo "$X"cd',
	noOutput: "!true",
	blankOutput: "!printf ' \\n'",
	emptyCommand: "!",
	nonzeroExit: "!echo key; exit 3",
	missingProgram: "!omk-no-such-program",
	stderrOnly: "!echo key >&2",
	stdinIsClosed: "!cat; echo end",
	invalidUtf8: "!printf 'a\\377b'",
	killedBySignal: "!echo key; kill -9 $$",
	overOneMebibyte: "!head -c 1048577 /dev/zero | tr '\\0' x",
	oneMebibyteOfBlanks: "!echo key; head -c 1048572 /dev/zero | tr '\\0' ' '",
	closesStdoutBeforeExit: "!echo key; exec >&-; sleep 1",
};
const cases = Object.entries(configs).map(([name, config]) => {
	return { name, config, value: resolveConfigValueUncached(config) ?? null };
});
const output = `${JSON.stringify(cases, null, 2)}\n`;
const target = new URL("../native/omk-providers/tests/fixtures/config-command.json", import.meta.url);
if (!args.includes("--check")) writeFileSync(target, output);
else if (readFileSync(target, "utf8") !== output) throw new Error("Node config command recording drift");
console.log(`PASS: ${cases.length} config command cases`);
