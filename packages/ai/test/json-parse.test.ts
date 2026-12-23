import { isDeepStrictEqual } from "node:util";
import { parse as partialParse } from "partial-json";
import { describe, expect, it } from "vitest";
import { parseJsonWithRepair, parseStreamingJson, repairJson } from "../src/utils/json-parse.ts";

describe("repairJson", () => {
	it.each([
		[String.raw`{"path":"C:\dir"}`, String.raw`{"path":"C:\\dir"}`],
		[String.raw`{"value":"\q\x"}`, String.raw`{"value":"\\q\\x"}`],
		['{"path":"trailing\\', '{"path":"trailing\\\\'],
	])("doubles invalid backslashes in %j", (input, expected) => {
		expect(repairJson(input)).toBe(expected);
	});

	it.each([
		["\b", String.raw`\b`],
		["\f", String.raw`\f`],
		["\n", String.raw`\n`],
		["\r", String.raw`\r`],
		["\t", String.raw`\t`],
		["\u0000", String.raw`\u0000`],
		["\u0001", String.raw`\u0001`],
		["\u001f", String.raw`\u001f`],
	])("escapes raw control character %j inside strings", (control, escaped) => {
		expect(repairJson(`{"text":"before${control}after"}`)).toBe(`{"text":"before${escaped}after"}`);
	});

	it("preserves every valid JSON escape", () => {
		const json = String.raw`{"text":"\"\\\/\b\f\n\r\t\u00e9\uABCD"}`;
		expect(repairJson(json)).toBe(json);
	});

	it("keeps escaped quotes inside the string while repairing later escapes", () => {
		expect(repairJson(String.raw`{"text":"say \"C:\dir\""}`)).toBe(String.raw`{"text":"say \"C:\\dir\""}`);
	});

	it("does not change text or control characters outside strings", () => {
		const json = ' \n\\q {"value":"ok"}\t\\x\u0001';
		expect(repairJson(json)).toBe(json);
	});

	it.each(["", '{"value":1}', '"plain text"'])("leaves %j unchanged", (json) => {
		expect(repairJson(json)).toBe(json);
	});
});

describe("parseJsonWithRepair", () => {
	it.each<[string, unknown]>([
		['{"value":1,"nested":[true,null]}', { value: 1, nested: [true, null] }],
		["[1,2]", [1, 2]],
		['"text"', "text"],
		["42", 42],
		["false", false],
		["null", null],
	])("parses valid JSON %j", (json, expected) => {
		expect(parseJsonWithRepair<unknown>(json)).toEqual(expected);
	});

	it("repairs a raw newline before parsing", () => {
		expect(parseJsonWithRepair('{"text":"line\nbreak"}')).toEqual({ text: "line\nbreak" });
	});

	it("repairs an invalid escape before parsing", () => {
		expect(parseJsonWithRepair(String.raw`{"path":"C:\dir"}`)).toEqual({ path: String.raw`C:\dir` });
	});

	it.each(["not json", '{"value":}', '{"text":"line\nbreak",}'])(
		"throws SyntaxError when %j cannot be repaired",
		(json) => {
			expect(() => parseJsonWithRepair(json)).toThrow(SyntaxError);
		},
	);
});

describe("parseStreamingJson", () => {
	it.each([undefined, "", " ", "\t\r\n"])("returns an empty object for %j", (json) => {
		expect(parseStreamingJson(json)).toEqual({});
	});

	it.each<[string, unknown]>([
		['{"value":1,"nested":[true,null]}', { value: 1, nested: [true, null] }],
		["[1,2]", [1, 2]],
		['"text"', "text"],
		["42", 42],
		["false", false],
		["null", null],
	])("preserves the value of complete JSON %j", (json, expected) => {
		expect(parseStreamingJson<unknown>(json)).toEqual(expected);
	});

	it("repairs malformed complete JSON before falling back to partial parsing", () => {
		expect(parseStreamingJson('{"text":"line\nbreak"}')).toEqual({ text: "line\nbreak" });
	});

	it.each<[string, unknown]>([
		['{"a":1,"b":"hel', { a: 1, b: "hel" }],
		['{"nested":{"list":[1,2', { nested: { list: [1, 2] } }],
		['{"a":1,"b":', { a: 1 }],
	])("falls back to partial parsing for %j", (json, expected) => {
		expect(parseStreamingJson(json)).toEqual(expected);
	});

	it("repairs a truncated string when unrepaired partial parsing also fails", () => {
		expect(parseStreamingJson('"line\nbreak')).toBe("line\nbreak");
	});

	it("returns an empty object when the partial parser produces null", () => {
		expect(parseStreamingJson("nu")).toEqual({});
	});

	it.each(["garbage", "}", "\\q"])("returns an empty object instead of throwing for %j", (json) => {
		expect(parseStreamingJson(json)).toEqual({});
	});
});

/** The general path on its own: every input parseStreamingJson sees must give this result. */
function generalParse(json: string): unknown {
	if (json.trim() === "") return {};
	try {
		return parseJsonWithRepair(json);
	} catch {
		try {
			return partialParse(json) ?? {};
		} catch {
			try {
				return partialParse(repairJson(json)) ?? {};
			} catch {
				return {};
			}
		}
	}
}

const differences = (inputs: Iterable<string>) => {
	const found: string[] = [];
	for (const input of inputs) {
		if (!isDeepStrictEqual(parseStreamingJson(input), generalParse(input)) && found.length < 5) found.push(input);
	}
	return found;
};

const TEXT = 'one\n\t"quoted" \\back\\ /slash/ é 한글 😀 \u0001\u2028 \ud800 {[,:]} \\u00e9';
const DOCUMENTS: unknown[] = [
	{ path: "src/a.ts", content: TEXT },
	{
		path: "p",
		edits: [
			{ oldText: "a", newText: TEXT },
			{ oldText: "", newText: "x" },
		],
	},
	{ list: [1, -2.5e3, 0.5, true, false, null, "s", [], {}], nested: { deep: { er: ["a", ["b"]] } } },
	[TEXT, { a: TEXT }],
	TEXT,
	{ "": "", " k ": " v ", 'q"k': "escaped key", 한글: "값" },
];
const serialized = (document: unknown) => {
	const compact = JSON.stringify(document);
	return [
		compact,
		JSON.stringify(document, null, 2),
		// Non-ASCII written as \u escapes, so cuts land inside them.
		compact.replace(/[\u0080-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
		// What some models send: raw control characters and invalid escapes inside strings.
		compact
			.replace(/\\n/g, "\n")
			.replace(/\\t/g, "\t"),
		compact.replace(/\\\\/g, "\\q"),
	];
};
const HANDWRITTEN = [
	'{"a":"C:\\dir\\new","b":"x',
	'{"a":1,"b":"x",}',
	'{"a":1 "b":"x',
	'[1 "x',
	'{"__proto__":{"x":1},"b":"y',
	'{"\\u005f_proto__":"x","c":"d',
	'{"a":"x","a":"y',
	'{"a":-,"b":"c',
	'{"a":1.e5,"b":"c',
	'{"a":Infinity,"b":"c',
	'  {"a":"trailing spaces   ',
	'\ufeff{"a":"b',
	'"\\u12',
	'"\\u12\\',
	'{"a":"x\\u00\\',
	'{"a":"\\\\u12',
	'{"a":"\\\\\\u12',
	'{"a":"line\nbreak\\',
	'garbage"abc',
	'{a:"x',
	'[[[["deep',
];

describe("parseStreamingJson on a cut string", () => {
	it("gives the general result for every prefix of varied JSON", () => {
		const inputs = [...DOCUMENTS.flatMap(serialized), ...HANDWRITTEN];
		const prefixes = inputs.flatMap((json) =>
			Array.from({ length: json.length }, (_, end) => json.slice(0, end + 1)),
		);
		expect(differences(prefixes)).toEqual([]);
	});

	it("reads on after an empty array that holds a space, where the partial parser stops", () => {
		expect(parseStreamingJson('{"edits":[ ],"path":"src/a')).toEqual({ edits: [], path: "src/a" });
	});

	it("gives the general result for random fragments", () => {
		const alphabet = [
			"{",
			"}",
			"[",
			"]",
			":",
			",",
			'"',
			"\\",
			"u",
			"0",
			"1",
			"a",
			"n",
			"t",
			"\n",
			" ",
			'"a":',
			'\\"',
		];
		let seed = 7;
		const next = (size: number) => {
			seed = (seed * 48271) % 2147483647;
			return seed % size;
		};
		const fragments = Array.from({ length: 30_000 }, () =>
			Array.from({ length: 1 + next(16) }, () => alphabet[next(alphabet.length)]).join(""),
		);
		expect(differences(fragments.map((fragment) => (next(2) ? `{"k":"${fragment}` : fragment)))).toEqual([]);
	});

	// Providers parse the growing arguments on every delta, so the cut-string case must stay near native cost.
	it("costs a few native parses when cut inside a long string", () => {
		const complete = JSON.stringify({ path: "a.ts", content: 'const s = "x";\n'.repeat(70_000) });
		const cut = complete.slice(0, -2);
		const fastest = (run: () => unknown) => {
			let best = Number.POSITIVE_INFINITY;
			for (let attempt = 0; attempt < 7; attempt++) {
				const started = performance.now();
				run();
				best = Math.min(best, performance.now() - started);
			}
			return best;
		};
		expect(fastest(() => parseStreamingJson(cut))).toBeLessThan(fastest(() => JSON.parse(complete)) * 5 + 5);
	});
});
