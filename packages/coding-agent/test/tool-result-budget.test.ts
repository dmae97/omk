import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ImageContent, TextContent } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ToolResultEvent, ToolResultEventResult } from "../src/core/extensions/types.ts";
import { countCodePoints } from "../src/core/frontier-harness/codepoint-prune.ts";
import {
	DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
	DEFAULT_TOOL_RESULT_BUDGET_EXEMPT_TOOLS,
	enforceToolResultBudget,
	isToolResultBudgetEnabled,
	MAX_TOOL_RESULT_BUDGET_CODE_POINTS,
	MIN_TOOL_RESULT_BUDGET_CODE_POINTS,
	resolveToolResultBudgetCodePoints,
	spillToolOutput,
	TOOL_RESULT_BUDGET_ENV,
	TOOL_RESULT_BUDGET_MAX_CHARS_ENV,
} from "../src/core/tool-result-budget.ts";
import { createToolResultBudgetExtension } from "../src/core/tool-result-budget-extension.ts";

function hasLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 >= text.length) return true;
			const next = text.charCodeAt(i + 1);
			if (next < 0xdc00 || next > 0xdfff) return true;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
}

describe("tool-result-budget", () => {
	let spillBaseDir: string;

	beforeEach(() => {
		spillBaseDir = mkdtempSync(join(tmpdir(), "omk-trb-test-"));
	});

	afterEach(() => {
		rmSync(spillBaseDir, { recursive: true, force: true });
	});

	it("flag-off G0 parity: extension registers zero handlers when OMK_TOOL_RESULT_BUDGET is unset", async () => {
		expect(isToolResultBudgetEnabled({})).toBe(false);
		expect(isToolResultBudgetEnabled({ [TOOL_RESULT_BUDGET_ENV]: "0" })).toBe(false);
		expect(isToolResultBudgetEnabled({ [TOOL_RESULT_BUDGET_ENV]: "true" })).toBe(false);
		expect(isToolResultBudgetEnabled({ [TOOL_RESULT_BUDGET_ENV]: "1" })).toBe(true);
		expect(isToolResultBudgetEnabled({ [TOOL_RESULT_BUDGET_ENV]: " 1 " })).toBe(true);

		const bus = createEventBus();
		const offExt = await loadExtensionFromFactory(
			createToolResultBudgetExtension({ env: {}, spillDir: spillBaseDir }),
			spillBaseDir,
			bus,
			createExtensionRuntime(),
			"<test:tool-result-budget-off>",
		);
		expect(offExt.handlers.size).toBe(0);
		expect(offExt.commands.size).toBe(0);
		expect(offExt.tools.size).toBe(0);
	});

	it("parses and clamps OMK_TOOL_RESULT_BUDGET_MAX_CHARS across valid, out-of-range, and invalid inputs", () => {
		expect(resolveToolResultBudgetCodePoints({})).toBe(DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "" })).toBe(
			DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "   " })).toBe(
			DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "abc" })).toBe(
			DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "8192px" })).toBe(
			DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "8192.5" })).toBe(
			DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "-10000" })).toBe(
			DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "0" })).toBe(
			DEFAULT_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "100" })).toBe(
			MIN_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "4095" })).toBe(
			MIN_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "4096" })).toBe(4_096);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: " 65536 " })).toBe(65_536);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "262144" })).toBe(262_144);
		expect(resolveToolResultBudgetCodePoints({ [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "500000" })).toBe(
			MAX_TOOL_RESULT_BUDGET_CODE_POINTS,
		);
	});

	it("passes exempt tools (read, bash) through untouched without spilling even above budget", () => {
		expect(DEFAULT_TOOL_RESULT_BUDGET_EXEMPT_TOOLS.has("read")).toBe(true);
		expect(DEFAULT_TOOL_RESULT_BUDGET_EXEMPT_TOOLS.has("bash")).toBe(true);

		const hugeContent: (TextContent | ImageContent)[] = [{ type: "text", text: "x".repeat(80_000) }];
		for (const toolName of ["read", "bash"]) {
			const outcome = enforceToolResultBudget(toolName, hugeContent, {
				maxCodePoints: 4_096,
				spillDir: spillBaseDir,
			});
			expect(outcome.trimmed).toBe(false);
			expect(outcome.content).toBe(hugeContent);
		}
		expect(readdirSync(spillBaseDir)).toEqual([]);
	});

	it("returns trimmed: false and creates no spill files when output is at or below maxCodePoints", () => {
		const exactLimitContent: (TextContent | ImageContent)[] = [{ type: "text", text: "a".repeat(4_096) }];
		const underLimitContent: (TextContent | ImageContent)[] = [{ type: "text", text: "short" }];
		const imageOnlyContent: (TextContent | ImageContent)[] = [
			{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
		];

		for (const content of [exactLimitContent, underLimitContent, imageOnlyContent]) {
			const outcome = enforceToolResultBudget("mcp__browser__dom", content, {
				maxCodePoints: 4_096,
				spillDir: spillBaseDir,
			});
			expect(outcome.trimmed).toBe(false);
			expect(outcome.content).toBe(content);
		}
		expect(readdirSync(spillBaseDir)).toEqual([]);
	});

	it("trims oversized non-exempt tool output surrogate-safely, preserves images, and writes verbatim 0600/0700 spill file", () => {
		const headSection = `HEAD_START_${"🚀".repeat(2_600)}`;
		const middleSection = `_MIDDLE_${"🧪".repeat(4_000)}_`;
		const tailSection = `${"🎉".repeat(1_500)}_TAIL_END`;
		const imageBlock: ImageContent = {
			type: "image",
			data: "R0lGODlhAQABAAAAACw=",
			mimeType: "image/gif",
		};
		const content: (TextContent | ImageContent)[] = [
			{ type: "text", text: headSection + middleSection },
			imageBlock,
			{ type: "text", text: tailSection },
		];
		const fullText = headSection + middleSection + tailSection;
		const totalCodePoints = countCodePoints(fullText);

		const outcome = enforceToolResultBudget("mcp__browser__snapshot", content, {
			maxCodePoints: 4_096,
			spillDir: spillBaseDir,
		});

		expect(outcome.trimmed).toBe(true);
		if (!outcome.trimmed) throw new Error("expected trimmed outcome");

		expect(outcome.originalCodePoints).toBe(totalCodePoints);
		expect(outcome.savedCodePoints).toBeGreaterThan(0);
		expect(outcome.spillPath).toBeDefined();
		const spillPath = outcome.spillPath!;
		expect(existsSync(spillPath)).toBe(true);
		expect(readFileSync(spillPath, "utf8")).toBe(fullText);
		expect(basename(spillPath)).toMatch(/^mcp__browser__snapshot-[0-9a-f]{12}\.txt$/);

		if (process.platform !== "win32") {
			expect(statSync(dirname(spillPath)).mode & 0o777).toBe(0o700);
			expect(statSync(spillPath).mode & 0o777).toBe(0o600);
		}

		const preservedImages = outcome.content.filter((b): b is ImageContent => b.type === "image");
		expect(preservedImages).toEqual([imageBlock]);

		const combinedReturnedText = outcome.content
			.filter((b): b is TextContent => b.type === "text")
			.map((b) => b.text)
			.join("");
		expect(hasLoneSurrogate(combinedReturnedText)).toBe(false);
		expect(combinedReturnedText.startsWith("HEAD_START_🚀")).toBe(true);
		expect(combinedReturnedText.endsWith("🎉_TAIL_END")).toBe(true);
		expect(combinedReturnedText).not.toContain("_MIDDLE_");
		expect(combinedReturnedText).toContain(spillPath);
		expect(combinedReturnedText).toContain("use read with offset/limit to inspect omitted lines.");
	});

	it("sanitizes unsafe tool names and falls back cleanly when spilling fails", () => {
		const sanitizedPath = spillToolOutput("../../etc/passwd:dump", "payload", spillBaseDir);
		expect(sanitizedPath).toBeDefined();
		expect(basename(sanitizedPath!)).toMatch(/^etc_passwd_dump-[0-9a-f]{12}\.txt$/);

		const fallbackNamePath = spillToolOutput("///...", "payload-2", spillBaseDir);
		expect(fallbackNamePath).toBeDefined();
		expect(basename(fallbackNamePath!)).toMatch(/^tool-[0-9a-f]{12}\.txt$/);

		const missingDir = join(spillBaseDir, "does-not-exist", "nested");
		const content: (TextContent | ImageContent)[] = [{ type: "text", text: "z".repeat(10_000) }];
		const outcome = enforceToolResultBudget("mcp__broken_spill__dump", content, {
			maxCodePoints: 4_096,
			spillDir: missingDir,
		});
		expect(outcome.trimmed).toBe(true);
		if (!outcome.trimmed) throw new Error("expected trimmed outcome");
		expect(outcome.spillPath).toBeUndefined();
		const text = (outcome.content[0] as TextContent).text;
		expect(text).toContain("[tool_result_budget: mcp__broken_spill__dump output");
		expect(text).toContain("middle omitted.]");
		expect(text).not.toContain("Full output saved to");
	});

	it("extension tool_result handler replaces oversized custom tool content and returns undefined for exempt or small tools", async () => {
		const bus = createEventBus();
		const ext = await loadExtensionFromFactory(
			createToolResultBudgetExtension({
				env: { [TOOL_RESULT_BUDGET_ENV]: "1", [TOOL_RESULT_BUDGET_MAX_CHARS_ENV]: "4096" },
				spillDir: spillBaseDir,
			}),
			spillBaseDir,
			bus,
			createExtensionRuntime(),
			"<test:tool-result-budget-on>",
		);

		const handlers = ext.handlers.get("tool_result");
		expect(handlers).toHaveLength(1);
		const handler = handlers![0];

		const largePayload = `START:${"A".repeat(12_000)}:END`;
		const mcpEvent: ToolResultEvent = {
			type: "tool_result",
			toolCallId: "tc-1",
			toolName: "mcp__github__get_file",
			input: {},
			content: [{ type: "text", text: largePayload }],
			isError: false,
			details: {},
		};
		const mcpResult = (await handler(mcpEvent, {})) as ToolResultEventResult | undefined;
		expect(mcpResult).toBeDefined();
		expect(mcpResult?.content).toBeDefined();
		const mcpText = (mcpResult!.content![0] as TextContent).text;
		expect(mcpText.startsWith("START:A")).toBe(true);
		expect(mcpText.endsWith("A:END")).toBe(true);
		expect(mcpText).toContain("Full output saved to");

		const spillDirs = readdirSync(spillBaseDir);
		expect(spillDirs).toHaveLength(1);
		const spillFiles = readdirSync(join(spillBaseDir, spillDirs[0]));
		expect(spillFiles).toHaveLength(1);
		expect(readFileSync(join(spillBaseDir, spillDirs[0], spillFiles[0]), "utf8")).toBe(largePayload);

		const readEvent: ToolResultEvent = {
			type: "tool_result",
			toolCallId: "tc-2",
			toolName: "read",
			input: { path: "big.txt" },
			content: [{ type: "text", text: largePayload }],
			isError: false,
			details: undefined,
		};
		expect(await handler(readEvent, {})).toBeUndefined();

		const smallMcpEvent: ToolResultEvent = {
			type: "tool_result",
			toolCallId: "tc-3",
			toolName: "mcp__github__get_file",
			input: {},
			content: [{ type: "text", text: "tiny result" }],
			isError: false,
			details: {},
		};
		expect(await handler(smallMcpEvent, {})).toBeUndefined();
	});
});
