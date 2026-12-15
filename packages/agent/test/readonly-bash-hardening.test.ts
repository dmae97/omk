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
});
