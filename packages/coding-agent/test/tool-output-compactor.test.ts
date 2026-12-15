import { describe, expect, it } from "vitest";
import { compactToolOutput } from "../src/core/tools/tool-output-compactor.ts";

describe("P1-3: compactToolOutput", () => {
	it("strips ANSI escapes, resolves carriage-return progress frames, and folds repeated boilerplate lines while preserving errors", () => {
		const raw = [
			"\x1b[32mCompiling\x1b[0m 10%\r\x1b[32mCompiling\x1b[0m 50%\r\x1b[32mCompiled\x1b[0m 100%",
			"downloading chunk",
			"downloading chunk",
			"downloading chunk",
			"downloading chunk",
			"downloading chunk",
			"",
			"",
			"",
			"",
			"\x1b[31mFAIL\x1b[0m src/core/auth.ts:42 - expected 200, got 401",
		].join("\n");

		const result = compactToolOutput(raw);
		expect(result.applied).toBe(true);
		expect(result.savedBytes).toBeGreaterThan(0);
		expect(result.collapsedDuplicateLines).toBe(4);
		expect(result.collapsedBlankLines).toBe(3);
		expect(result.text).toContain("Compiled 100%");
		expect(result.text).not.toContain("Compiling 10%");
		expect(result.text).not.toContain("\x1b[");
		expect(result.text).toContain("[... repeated 4 more times]");
		expect(result.text).toContain("FAIL src/core/auth.ts:42 - expected 200, got 401");
	});

	it("leaves short clean diagnostic output byte-identical", () => {
		const raw = "PASS test/a.test.ts (3 tests)\nDone in 0.4s";
		const result = compactToolOutput(raw);
		expect(result.applied).toBe(false);
		expect(result.savedBytes).toBe(0);
		expect(result.text).toBe(raw);
	});

	it("normalizes repeating CI timestamps, multi-line progress bars, backspaces, and bare ESC while preserving errors", () => {
		const raw = [
			"2026-12-15T16:00:01.100Z \x1b[36m[cache]\x1b[0m\x1b(B Checking build layer sha256:abc",
			"2026-12-15T16:00:02.200Z \x1b[36m[cache]\x1b[0m\x1b(B Checking build layer sha256:abc",
			"2026-12-15T16:00:03.300Z \x1b[36m[cache]\x1b[0m\x1b(B Checking build layer sha256:abc",
			"2026-12-15T16:00:04.400Z \x1b[36m[cache]\x1b[0m\x1b(B Checking build layer sha256:abc",
			"2026-12-15T16:01:01.000Z Downloading [====>     ] 25% (12.5 MB / 50.0 MB)",
			"2026-12-15T16:01:02.000Z Downloading [=======>  ] 50% (25.0 MB / 50.0 MB)",
			"2026-12-15T16:01:03.000Z Downloading [=========>] 75% (37.5 MB / 50.0 MB)",
			"2026-12-15T16:01:04.000Z Downloading [==========] 100% (50.0 MB / 50.0 MB)",
			"2026-12-15T16:01:05.000Z Loading |\b/\b-\b\\ready",
			"2026-12-15T16:01:06.000Z FAIL src/auth.ts - expected 401, got 200",
			"2026-12-15T16:01:07.000Z ERROR E001: token rejected",
			"2026-12-15T16:01:08.000Z ERROR E002: session expired",
		].join("\n");

		const result = compactToolOutput(raw);
		expect(result.applied).toBe(true);
		expect(result.compactedBytes).toBeLessThan(result.originalBytes);
		expect(result.strippedTimestamps).toBe(9);
		expect(result.collapsedDuplicateLines).toBe(3);
		expect(result.collapsedProgressLines).toBe(3);
		expect(result.text).toContain("[... repeated 3 more times]");
		expect(result.text).toContain("[... 3 progress updates omitted]");
		expect(result.text).toContain("100% (50.0 MB / 50.0 MB)");
		expect(result.text).not.toContain("25% (12.5 MB / 50.0 MB)");
		expect(result.text).not.toContain("\x1b");
		expect(result.text).not.toContain("\b");
		expect(result.text).toContain("ready");
		expect(result.text).toContain("2026-12-15T16:01:06.000Z FAIL src/auth.ts - expected 401, got 200");
		expect(result.text).toContain("2026-12-15T16:01:07.000Z ERROR E001: token rejected");
		expect(result.text).toContain("2026-12-15T16:01:08.000Z ERROR E002: session expired");
	});

	it("never collapses distinct protected error lines, tables, coverage rows, or swallows lines on unterminated ESC", () => {
		const upperErrs = [
			"ERROR shard 1 failed at 10% (1/10)",
			"ERROR shard 2 failed at 20% (2/10)",
			"ERROR shard 3 failed at 30% (3/10)",
			"ERROR shard 4 failed at 40% (4/10)",
		].join("\n");
		expect(compactToolOutput(upperErrs).text).toBe(upperErrs);

		const lowerErrs = [
			"error: disk write failed 10% (1/10)",
			"error: disk write failed 20% (2/10)",
			"error: disk write failed 30% (3/10)",
		].join("\n");
		expect(compactToolOutput(lowerErrs).collapsedProgressLines).toBe(0);
		expect(compactToolOutput(lowerErrs).text).toBe(lowerErrs);

		const tableAndCoverage = [
			"│ metric_a ─── 10% (1/10) 10ms",
			"│ metric_b ─── 20% (2/10) 20ms",
			"│ metric_c ─── 30% (3/10) 30ms",
			"branch coverage: 12% (12/100)",
			"branch coverage: 45% (45/100)",
			"branch coverage: 89% (89/100)",
		].join("\n");
		const tableRes = compactToolOutput(tableAndCoverage);
		expect(tableRes.collapsedProgressLines).toBe(0);
		expect(tableRes.text).toBe(tableAndCoverage);

		const unterminatedEsc = "ok\u001B_unterminated\nIMPORTANT ERROR LINE\nnext\u0007end";
		expect(compactToolOutput(unterminatedEsc).text).toContain("IMPORTANT ERROR LINE");
	});
});
