// Regression test: the edit tool read the whole file with every line ending as LF, then wrote all of them back as the
// ending of the first line. One edit rewrote every line of a file with mixed endings and turned a CR inside a string
// into a line break. It also decoded files that are not UTF-8, which replaced their other characters with U+FFFD. The
// displayed diff showed none of this, because it compares the normalized text.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyEditsToNormalizedContent, computeEditsDiff, normalizeToLF } from "../../src/core/tools/edit-diff.ts";
import { replaceInOriginal } from "../../src/core/tools/edit-original.ts";
import { createEditTool } from "../../src/index.ts";

let dir: string;
let file: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "omk-edit-bytes-"));
	file = join(dir, "file.txt");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const edit = (edits: { oldText: string; newText: string }[]) =>
	createEditTool(dir).execute("t", { path: "file.txt", edits });

describe("an edit changes nothing outside the text it replaces", () => {
	it.each([
		["a mostly LF file that starts with CRLF", "a\r\nb\nc\nd\n", "a\r\nB\nc\nd\n"],
		["a mostly CRLF file that starts with LF", "a\nb\r\nc\r\nd\r\n", "a\nB\r\nc\r\nd\r\n"],
		["a carriage return inside a string", "x = 'p\rq'\nb\n", "x = 'p\rq'\nB\n"],
		["a byte order mark and CRLF", "\ufeffa\r\nb\r\n", "\ufeffa\r\nB\r\n"],
	])("%s", async (_name, before, after) => {
		writeFileSync(file, before);
		await edit([{ oldText: "b", newText: "B" }]);
		expect(readFileSync(file, "utf8")).toBe(after);
	});

	it("ends new lines like the line they replace", async () => {
		writeFileSync(file, "a\nb\r\nc\r\nd\ne\n");
		await edit([
			{ oldText: "b\nc", newText: "1\n2\n3" },
			{ oldText: "e", newText: "4\n5" },
		]);
		expect(readFileSync(file, "utf8")).toBe("a\n1\r\n2\r\n3\r\nd\n4\n5\n");
	});

	it("replaces the same characters in the original as in the normalized text", () => {
		const text = fc
			.array(fc.constantFrom("a", "b", "\r", "\n", "\r\n"), { maxLength: 24 })
			.map((parts) => parts.join(""));
		const spans = fc.array(fc.tuple(fc.nat(6), fc.nat(4), fc.constantFrom("", "x", "x\ny", "\n")), { maxLength: 4 });
		fc.assert(
			fc.property(text, spans, (original, gaps) => {
				// One entry per character of the normalized text.
				const characters = original.match(/\r\n|./gs) ?? [];
				expect(characters).toHaveLength(normalizeToLF(original).length);
				const replacements = [];
				let expected = "";
				let at = 0;
				for (const [gap, size, newText] of gaps) {
					const matchIndex = Math.min(at + gap, characters.length);
					const end = Math.min(matchIndex + size, characters.length);
					replacements.push({ matchIndex, matchLength: end - matchIndex, newText });
					const breaks = (part: string[]) => part.filter((character) => character.endsWith("\n"));
					const ending =
						breaks(characters.slice(matchIndex))[0] ?? breaks(characters.slice(0, matchIndex)).at(-1) ?? "\n";
					expected += characters.slice(at, matchIndex).join("") + newText.replaceAll("\n", ending);
					at = end;
				}
				expected += characters.slice(at).join("");
				expect(replaceInOriginal(original, replacements)).toBe(expected);
			}),
			{ numRuns: 2000 },
		);
	});
});

describe("a file that is not UTF-8", () => {
	// "한글" in EUC-KR.
	const bytes = Buffer.concat([
		Buffer.from("/* "),
		Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]),
		Buffer.from(" */\nint b;\n"),
	]);

	it("is refused and stays as it is, and the preview says so too", async () => {
		writeFileSync(file, bytes);
		const edits = [{ oldText: "int b;", newText: "int c;" }];
		await expect(edit(edits)).rejects.toThrow(/not UTF-8/);
		expect(readFileSync(file).equals(bytes)).toBe(true);
		expect(await computeEditsDiff("file.txt", edits, dir)).toEqual({ error: expect.stringMatching(/not UTF-8/) });
	});
});

it("reports where each replacement goes", () => {
	const { replacements } = applyEditsToNormalizedContent(
		"a\nb\nc\n",
		[
			{ oldText: "c", newText: "C" },
			{ oldText: "a", newText: "A" },
		],
		"f",
	);
	expect(replacements.map(({ matchIndex, matchLength, newText }) => [matchIndex, matchLength, newText])).toEqual([
		[0, 1, "A"],
		[4, 1, "C"],
	]);
});
