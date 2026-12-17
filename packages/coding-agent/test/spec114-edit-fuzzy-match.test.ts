import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUN_LOG_DIR_ENV } from "../src/core/run-log.ts";
import { createEditTool, createEditToolDefinition } from "../src/core/tools/edit.ts";
import { computeEditsDiff } from "../src/core/tools/edit-diff.ts";
import { EDIT_MATCH_RUN_LOG } from "../src/core/tools/edit-match-observe.ts";
import { EDIT_FUZZY_MATCH_ENV } from "../src/core/tools/edit-stage-match.ts";
import { EDIT_CASES } from "./edit-match-observe-cases.ts";

let dir: string;
let logDir: string;
let savedFuzzy: string | undefined;
let savedLogDir: string | undefined;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "omk-spec114-"));
	logDir = mkdtempSync(join(tmpdir(), "omk-spec114-log-"));
	savedFuzzy = process.env[EDIT_FUZZY_MATCH_ENV];
	savedLogDir = process.env[RUN_LOG_DIR_ENV];
	delete process.env[EDIT_FUZZY_MATCH_ENV];
	delete process.env[RUN_LOG_DIR_ENV];
});

afterEach(() => {
	if (savedFuzzy === undefined) delete process.env[EDIT_FUZZY_MATCH_ENV];
	else process.env[EDIT_FUZZY_MATCH_ENV] = savedFuzzy;
	if (savedLogDir === undefined) delete process.env[RUN_LOG_DIR_ENV];
	else process.env[RUN_LOG_DIR_ENV] = savedLogDir;
	rmSync(dir, { recursive: true, force: true });
	rmSync(logDir, { recursive: true, force: true });
});

function readEditLogs(): Record<string, unknown>[] {
	try {
		return readFileSync(join(logDir, `${EDIT_MATCH_RUN_LOG}.jsonl`), "utf-8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	} catch {
		return [];
	}
}

async function runEdit(fileName: string, initial: string, edits: { oldText: string; newText: string }[]) {
	const filePath = join(dir, fileName);
	writeFileSync(filePath, initial);
	const tool = createEditTool(dir);
	try {
		const res = await tool.execute("call-1", { path: fileName, edits });
		return {
			ok: true as const,
			text: (res.content[0] as { text: string }).text,
			details: res.details,
			file: readFileSync(filePath, "utf-8"),
		};
	} catch (error) {
		return { ok: false as const, error: (error as Error).message, file: readFileSync(filePath, "utf-8") };
	}
}

describe("Spec 114: OMK_EDIT_FUZZY_MATCH", () => {
	it("1. flag off preserves baseline outcomes and bytes for all observe cases and indent drift", async () => {
		for (const c of EDIT_CASES) {
			delete process.env[EDIT_FUZZY_MATCH_ENV];
			const unset = await runEdit(`${c.name}.txt`, c.file, c.edits);
			process.env[EDIT_FUZZY_MATCH_ENV] = "0";
			const zero = await runEdit(`${c.name}.txt`, c.file, c.edits);
			expect(zero).toEqual(unset);
		}
		delete process.env[EDIT_FUZZY_MATCH_ENV];
		const indentDrift = await runEdit("indent.ts", "function f() {\n    const a = 1;\n    return a;\n}\n", [
			{ oldText: "  const a = 1;\n  return a;", newText: "  const a = 2;\n  return a;" },
		]);
		expect(indentDrift.ok).toBe(false);
		expect(indentDrift.file).toBe("function f() {\n    const a = 1;\n    return a;\n}\n");
	});

	it("2. flag on exact match uses stage 1 and produces identical bytes to flag off", async () => {
		const content = "const a = 1;\nconst b = 2;\n";
		const edits = [{ oldText: "const b = 2;", newText: "const b = 3;" }];
		delete process.env[EDIT_FUZZY_MATCH_ENV];
		const off = await runEdit("exact-off.ts", content, edits);
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const on = await runEdit("exact-on.ts", content, edits);
		expect(on.ok).toBe(true);
		expect(off.ok).toBe(true);
		expect(on.file).toBe(off.file);
		expect(readEditLogs()[0]).toMatchObject({ ok: true, matchStages: [1], fuzzyFlag: true });
	});

	it("3. flag on trailing-whitespace drift uses stage 2 and preserves outside trailing spaces", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const content = "outside   \nconst x = 1;  \nconst y = 2;\nkeep   \n";
		const res = await runEdit("trail.ts", content, [
			{ oldText: "const x = 1;\nconst y = 2;", newText: "const x = 10;\nconst y = 20;" },
		]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("outside   \nconst x = 10;\nconst y = 20;\nkeep   \n");
		expect(readEditLogs()[0]).toMatchObject({ ok: true, matchStages: [2], fuzzyFlag: true });
	});

	it("4. flag on space indent drift (4 in file, 2 in oldText) uses stage 3 and re-indents to 4", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const content = "function f() {\n    const a = 1;\n    return a;\n}\n";
		const res = await runEdit("spaces.ts", content, [
			{ oldText: "  const a = 1;\n  return a;", newText: "  const a = 2;\n  return a + 1;" },
		]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("function f() {\n    const a = 2;\n    return a + 1;\n}\n");
		expect(readEditLogs()[0]).toMatchObject({ ok: true, matchStages: [3], fuzzyFlag: true });
	});

	it("5. flag on tabs in file and tabs-only oldText at another depth re-indents with tabs", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "fn f() {\n\t\tlet x = 1;\n\t\tx\n}\n";
		const res = await runEdit("tabs.rs", content, [
			{ oldText: "\tlet x = 1;\n\tx", newText: "\tlet x = 2;\n\tx + 1" },
		]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("fn f() {\n\t\tlet x = 2;\n\t\tx + 1\n}\n");
	});

	it("6. flag on nested block preserves relative indentation uniformly", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "if (ok) {\n    if (a) {\n      go();\n    }\n}\n";
		const res = await runEdit("nested.ts", content, [
			{
				oldText: "  if (a) {\n    go();\n  }",
				newText: "  if (a) {\n    if (b) {\n      go();\n    }\n  }",
			},
		]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("if (ok) {\n    if (a) {\n      if (b) {\n        go();\n      }\n    }\n}\n");
	});

	it("7. flag on mixed tabs/spaces indentation rejects and leaves file unchanged", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "fn f() {\n\t  let x = 1;\n\t  let y = 2;\n}\n";
		const res = await runEdit("mixed.rs", content, [
			{ oldText: "let x = 1;\nlet y = 2;", newText: "let x = 2;\nlet y = 3;" },
		]);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("(stage trim: mixed tabs/spaces)");
		expect(res.file).toBe(content);
	});

	it("8. flag on stage 3 with 2 candidates fails with duplicate error naming stage trim", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const content =
			"function a() {\n    const v = 1;\n    return v;\n}\nfunction b() {\n  const v = 1;\n  return v;\n}\n";
		const res = await runEdit("dup.ts", content, [
			{ oldText: "      const v = 1;\n      return v;", newText: "      const v = 2;\n      return v;" },
		]);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("(matched at stage trim)");
		expect(res.file).toBe(content);
		expect(readEditLogs()[0]).toMatchObject({ ok: false, reason: "multiple_matches", stage: 3, fuzzyFlag: true });
	});

	it("9. flag on stage 1 unique wins even when stage 3 would find 2 candidates", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const content = "function a() {\n    return 1;\n}\nfunction b() {\n  return 1;\n}\n";
		const res = await runEdit("s1-wins.ts", content, [{ oldText: "    return 1;", newText: "    return 2;" }]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("function a() {\n    return 2;\n}\nfunction b() {\n  return 1;\n}\n");
		expect(readEditLogs()[0]).toMatchObject({ ok: true, matchStages: [1], fuzzyFlag: true });
	});

	it("10. flag on CRLF + BOM file preserves CRLF and BOM at stage 3", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "\uFEFFfunction f() {\r\n    return 1;\r\n}\r\n";
		const res = await runEdit("crlf.ts", content, [{ oldText: "  return 1;", newText: "  return 2;" }]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("\uFEFFfunction f() {\r\n    return 2;\r\n}\r\n");
	});

	it("11. flag on multi-edit supports mixed stages and stays all-or-nothing on failure", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const content = "const a = 1;\nfunction f() {\n    const b = a;\n    return b;\n}\n";
		const okRes = await runEdit("multi-ok.ts", content, [
			{ oldText: "const a = 1;", newText: "const a = 10;" },
			{ oldText: "  const b = a;\n  return b;", newText: "  const b = a * 2;\n  return b;" },
		]);
		expect(okRes.ok).toBe(true);
		expect(okRes.file).toBe("const a = 10;\nfunction f() {\n    const b = a * 2;\n    return b;\n}\n");
		expect(readEditLogs()[0]).toMatchObject({ ok: true, matchStages: [1, 3], fuzzyFlag: true });

		const failRes = await runEdit("multi-fail.ts", content, [
			{ oldText: "const a = 1;", newText: "const a = 10;" },
			{ oldText: "missing line", newText: "nope" },
		]);
		expect(failRes.ok).toBe(false);
		expect(failRes.file).toBe(content);
	});

	it("12. flag on partial-line oldText does not match at stage 3", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "    const value = compute(1);\n";
		const res = await runEdit("partial.ts", content, [{ oldText: "  compute(1)", newText: "  compute(2)" }]);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("(no match at any stage: exact, trailing_ws, trim)");
		expect(res.file).toBe(content);
	});

	it("13. tool result text matches flag off for stage-3 hits (stage logged only in run log)", async () => {
		const content = "function f() {\n    const x = 1;\n    return x;\n}\n";
		delete process.env[EDIT_FUZZY_MATCH_ENV];
		const off = await runEdit("res-off.ts", content, [
			{ oldText: "    const x = 1;\n    return x;", newText: "    const x = 2;\n    return x;" },
		]);
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		process.env[RUN_LOG_DIR_ENV] = logDir;
		const on = await runEdit("res-on.ts", content, [
			{ oldText: "  const x = 1;\n  return x;", newText: "  const x = 2;\n  return x;" },
		]);
		expect(off.ok && on.ok).toBe(true);
		if (off.ok && on.ok) {
			expect(on.text.replace("res-on.ts", "F")).toBe(off.text.replace("res-off.ts", "F"));
		}
		expect(readEditLogs()[0]).toMatchObject({ ok: true, matchStages: [3], fuzzyFlag: true });
	});

	it("14. edit tool and computeEditsDiff agree on stage 2-3 hits and errors", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "function f() {\n    const x = 1;\n    return x;\n}\n";
		const edits = [{ oldText: "  const x = 1;\n  return x;", newText: "  const x = 2;\n  return x;" }];
		const filePath = join(dir, "parity.ts");
		writeFileSync(filePath, content);
		const preview = await computeEditsDiff("parity.ts", edits, dir);
		const applied = await runEdit("parity.ts", content, edits);
		expect("diff" in preview).toBe(true);
		expect(applied.ok).toBe(true);
		if ("diff" in preview && applied.ok) {
			expect(preview.diff).toBe(applied.details?.diff);
		}
		writeFileSync(join(dir, "parity-dup.ts"), "  a();\n  b();\n    a();\n    b();\n");
		const dupPreview = await computeEditsDiff(
			"parity-dup.ts",
			[{ oldText: "      a();\n      b();", newText: "      c();" }],
			dir,
		);
		expect("error" in dupPreview && dupPreview.error.includes("(matched at stage trim)")).toBe(true);
	});

	it("15. tool description and parameter schema are byte-identical with flag on and off", () => {
		delete process.env[EDIT_FUZZY_MATCH_ENV];
		const defOff = createEditToolDefinition(dir);
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const defOn = createEditToolDefinition(dir);
		expect(defOn.description).toBe(defOff.description);
		expect(defOn.promptSnippet).toBe(defOff.promptSnippet);
		expect(defOn.promptGuidelines).toEqual(defOff.promptGuidelines);
		expect(JSON.stringify(defOn.parameters)).toBe(JSON.stringify(defOff.parameters));
	});

	it("16. translates consistent spaces edit deterministically into a tab-indented file", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "function f() {\n\tif (ok) {\n\t\tgo();\n\t}\n}\n";
		const res = await runEdit("space-to-tab.ts", content, [
			{
				oldText: "  if (ok) {\n    go();\n  }",
				newText: "  if (ok) {\n    if (ready) {\n      go();\n    }\n  }",
			},
		]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("function f() {\n\tif (ok) {\n\t\tif (ready) {\n\t\t\tgo();\n\t\t}\n\t}\n}\n");
	});

	it("17. translates consistent tabs edit deterministically into a 4-space-indented file", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "function f() {\n    if (ok) {\n        go();\n    }\n}\n";
		const res = await runEdit("tab-to-space.ts", content, [
			{
				oldText: "\tif (ok) {\n\t\tgo();\n\t}",
				newText: "\tif (ok) {\n\t\tif (ready) {\n\t\t\tgo();\n\t\t}\n\t}",
			},
		]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe(
			"function f() {\n    if (ok) {\n        if (ready) {\n            go();\n        }\n    }\n}\n",
		);
	});

	it("18. rejects ambiguous fractional space indentation against a tab-indented file", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "function f() {\n\tif (ok) {\n\t\tgo();\n\t}\n}\n";
		const res = await runEdit("ambiguous-indent.ts", content, [
			{
				oldText: "    if (ok) {\n        go();\n    }",
				newText: "    if (ok) {\n       go();\n    }",
			},
		]);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain("(stage trim: mixed tabs/spaces)");
		expect(res.file).toBe(content);
	});

	it("19. stage 3 empty deletion removes the matched line cleanly without leaving a blank line", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const content = "function f() {\n    drop();\n    keep();\n}\n";
		const res = await runEdit("del.ts", content, [{ oldText: "      drop();\n", newText: "" }]);
		expect(res.ok).toBe(true);
		expect(res.file).toBe("function f() {\n    keep();\n}\n");
	});

	it("20. rejects overlapping duplicates and never false-matches phantom EOF lines", async () => {
		process.env[EDIT_FUZZY_MATCH_ENV] = "1";
		const overlap = await runEdit("overlap.txt", "a\na\na\n", [{ oldText: "a\na\n", newText: "b\n" }]);
		expect(overlap.ok).toBe(false);
		const phantom = await runEdit("phantom.txt", "foo\n", [{ oldText: " ", newText: "bar" }]);
		expect(phantom.ok).toBe(false);
		expect(phantom.file).toBe("foo\n");
	});
});
