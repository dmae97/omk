import { describe, expect, it } from "vitest";
import { isReadOnlyBashCommand } from "../src/readonly-bash-claim.ts";

describe("readonly-bash-claim hardening regressions", () => {
	it("rejects command execution flags and backslash workspace escapes", () => {
		expect(isReadOnlyBashCommand("sort --compress-program=sh data.txt")).toBe(false);
		expect(isReadOnlyBashCommand("sort --compress-program sh data.txt")).toBe(false);
		expect(isReadOnlyBashCommand("git diff --ext-diff HEAD")).toBe(false);
		expect(isReadOnlyBashCommand("cat '..\\outside.txt'")).toBe(false);
		expect(isReadOnlyBashCommand("cat C:/Windows/win.ini")).toBe(false);
		expect(isReadOnlyBashCommand("cat foo\0bar")).toBe(false);
	});

	it.each([
		"sort --outpu=out a.txt",
		"sort --ou=out a.txt",
		"sort --o out a.txt",
		"cat a.txt | sort --outp=out",
		"sort --compress-prog=sh a.txt",
		"tree -R -L 1 -H x",
		"tree -aR -L 1",
		"file -C -m magic",
		"file --compile -m magic",
		"file --comp -m magic",
		"tail --fol=name a.txt",
		"tail --f a.txt",
	])("rejects abbreviated or tool-specific options that write or never end: %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(false);
	});

	it.each([
		"sort --reverse a.txt",
		"sort -- a.txt",
		"tree -L 2",
		"file -m magic a.txt",
		"tail --lines=3 a.txt",
		"ls --color=never",
		"rg --follow a",
	])("still accepts %s", (command) => {
		expect(isReadOnlyBashCommand(command)).toBe(true);
	});
});
