import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spillTier3BulkStdout } from "../src/core/tools/tier3-obs-spill.ts";

const BUDGET = 3_072;

function split(content: string): { head: string[]; tail: string[] } {
	const lines = content.split("\n");
	const marker = lines.findIndex((line) => line.startsWith("[TIER_3_BULK_STDOUT"));
	return { head: lines.slice(0, marker), tail: lines.slice(marker + 1) };
}

describe("tier 3 spill uses its byte budget", () => {
	let obsDir: string;
	beforeAll(() => {
		obsDir = mkdtempSync(join(tmpdir(), "omk-tier3-"));
	});
	afterAll(() => rmSync(obsDir, { recursive: true, force: true }));

	it.each([0, 5, 20, 35])("keeps whole lines from both ends until the next one no longer fits (width %i)", (width) => {
		const lines = Array.from({ length: 900 }, (_, i) => `${i} 한${"x".repeat((i * 7) % (width + 1))}`);
		const { content, omittedLines } = spillTier3BulkStdout(lines.join("\n"), { obsDir });
		const { head, tail } = split(content);
		expect(head).toEqual(lines.slice(0, head.length));
		expect(tail).toEqual(lines.slice(-tail.length));
		expect(omittedLines).toBe(lines.length - head.length - tail.length);
		expect(head.length).toBeGreaterThan(15);
		expect(tail.length).toBeGreaterThan(25);
		const used = Buffer.byteLength(content);
		expect(used).toBeLessThanOrEqual(BUDGET);
		expect(used + width + 8).toBeGreaterThan(BUDGET - width);
	});

	it("still clips long lines to 15 head and 25 tail lines", () => {
		const { content } = spillTier3BulkStdout(Array(200).fill("y".repeat(300)).join("\n"), { obsDir });
		const { head, tail } = split(content);
		expect([head.length, tail.length]).toEqual([15, 25]);
	});

	it("does not duplicate lines when only CRLF bytes exceed the budget", () => {
		const lines = Array.from({ length: 700 }, (_, i) => `${i}`);
		const { content, omittedLines } = spillTier3BulkStdout(lines.join("\r\n"), { obsDir });
		const { head, tail } = split(content);
		expect(head.length + tail.length + omittedLines).toBe(lines.length);
		expect([...head, ...tail]).toEqual([...lines.slice(0, head.length), ...lines.slice(lines.length - tail.length)]);
	});
});
