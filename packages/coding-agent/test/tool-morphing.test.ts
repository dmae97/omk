import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createMorphedEditToolDefinition,
	formatMorphedPromptAppendix,
	parseSearchReplaceFences,
	parseStrReplaceCall,
	parseV4aApplyPatch,
	renderCanonicalPatchToDialect,
	resolveModelMorphFamily,
} from "../src/core/tool-morphing/index.ts";

describe("tool morphing adapter", () => {
	const dirs: string[] = [];
	const makeDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "omk-morph-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("maps model families to their pretraining-aligned patch dialects", () => {
		expect(resolveModelMorphFamily({ provider: "openai-codex", id: "gpt-5.3-codex" })).toBe("codex");
		expect(resolveModelMorphFamily({ provider: "anthropic", id: "claude-sonnet-4-6" })).toBe("claude-glm-kimi");
		expect(resolveModelMorphFamily({ provider: "zai", id: "glm-5.3-flash" })).toBe("claude-glm-kimi");
		expect(resolveModelMorphFamily({ provider: "moonshot", id: "kimi-k2.5" })).toBe("claude-glm-kimi");
		expect(resolveModelMorphFamily({ provider: "ollama", id: "qwen2.5-coder:32b" })).toBe("qwen-deepseek");
		expect(resolveModelMorphFamily({ provider: "deepseek", id: "deepseek-reasoner" })).toBe("qwen-deepseek");

		const appended = formatMorphedPromptAppendix("codex", "Base prompt");
		expect(appended).toContain('<tool_morph family="codex">');
		expect(formatMorphedPromptAppendix("codex", appended)).toBe(appended);
	});

	it("executes Codex V4A apply_patch for update, create, and delete operations", async () => {
		const dir = makeDir();
		writeFileSync(join(dir, "app.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
		writeFileSync(join(dir, "legacy.ts"), "export const old = true;\n", "utf8");

		const tool = createMorphedEditToolDefinition(dir, "codex");
		expect(tool.name).toBe("apply_patch");

		const patch = [
			"*** Begin Patch",
			"*** Update File: app.ts",
			"@@ -1 @@",
			"-export const a = 1;",
			"+export const a = 42;",
			" export const b = 2;",
			"*** Add File: created.ts",
			"+export const created = true;",
			"*** Delete File: legacy.ts",
			"*** End Patch",
		].join("\n");

		await tool.execute("tc-1", { patch }, undefined, undefined, {} as never);

		expect(readFileSync(join(dir, "app.ts"), "utf8")).toBe("export const a = 42;\nexport const b = 2;\n");
		expect(readFileSync(join(dir, "created.ts"), "utf8")).toBe("export const created = true;");
		expect(() => readFileSync(join(dir, "legacy.ts"), "utf8")).toThrow();
	});

	it("executes Claude/GLM/Kimi str_replace with start_line disambiguation", async () => {
		const dir = makeDir();
		writeFileSync(join(dir, "dup.ts"), "const x = 1;\nconst y = 2;\nconst x = 1;\n", "utf8");

		const tool = createMorphedEditToolDefinition(dir, "claude-glm-kimi");
		expect(tool.name).toBe("str_replace");

		await tool.execute(
			"tc-2",
			{ path: "dup.ts", old_string: "const x = 1;", new_string: "const x = 99;", start_line: 3 },
			undefined,
			undefined,
			{} as never,
		);

		expect(readFileSync(join(dir, "dup.ts"), "utf8")).toBe("const x = 1;\nconst y = 2;\nconst x = 99;\n");
	});

	it("executes Qwen/DeepSeek SEARCH/REPLACE blocks with fuzzy indentation recovery", async () => {
		const dir = makeDir();
		writeFileSync(
			join(dir, "indented.ts"),
			"export function run() {\n    if (true) {\n        return 1;\n    }\n}\n",
			"utf8",
		);

		const tool = createMorphedEditToolDefinition(dir, "qwen-deepseek");
		expect(tool.name).toBe("edit");

		const patch = [
			"<<<<<<< SEARCH",
			"if (true) {",
			"    return 1;",
			"}",
			"=======",
			"if (true) {",
			"    return 7;",
			"}",
			">>>>>>> REPLACE",
		].join("\n");

		await tool.execute("tc-3", { path: "indented.ts", patch }, undefined, undefined, {} as never);

		expect(readFileSync(join(dir, "indented.ts"), "utf8")).toBe(
			"export function run() {\n    if (true) {\n        return 7;\n    }\n}\n",
		);
	});

	it("translates CanonicalPatchIR cleanly across all three dialects", () => {
		const ir = parseStrReplaceCall({ path: "src/x.ts", old_string: "a()", new_string: "b()", start_line: 4 });
		const v4a = renderCanonicalPatchToDialect(ir, "v4a-apply-patch");
		const parsedV4a = parseV4aApplyPatch(v4a);
		expect(parsedV4a.operations[0]).toMatchObject({
			kind: "replace",
			path: "src/x.ts",
			oldText: "a()",
			newText: "b()",
		});

		const fenced = renderCanonicalPatchToDialect(ir, "search-replace-fence");
		const parsedFence = parseSearchReplaceFences("src/x.ts", fenced);
		expect(parsedFence.operations[0]).toMatchObject({
			kind: "replace",
			path: "src/x.ts",
			oldText: "a()",
			newText: "b()",
		});
	});

	it("supports V4A Move to + End of File markers and rolls back multi-op failures atomically", async () => {
		const dir = makeDir();
		writeFileSync(join(dir, "old.ts"), "export const v = 1;\n", "utf8");
		writeFileSync(join(dir, "keep.ts"), "export const keep = 1;\n", "utf8");

		const tool = createMorphedEditToolDefinition(dir, "codex");
		const movePatch = [
			"*** Begin Patch",
			"*** Update File: old.ts",
			"*** Move to: moved.ts",
			"@@ export const v",
			"-export const v = 1;",
			"+export const v = 2;",
			"*** End of File",
			"*** End Patch",
		].join("\n");
		await tool.execute("tc-move", { patch: movePatch }, undefined, undefined, {} as never);
		expect(() => readFileSync(join(dir, "old.ts"), "utf8")).toThrow();
		expect(readFileSync(join(dir, "moved.ts"), "utf8")).toBe("export const v = 2;\n");

		// Op 1 mutates keep.ts, Op 2 fails -> keep.ts must roll back to original content.
		const failingBatch = [
			"*** Begin Patch",
			"*** Update File: keep.ts",
			"@@ -1 @@",
			"-export const keep = 1;",
			"+export const keep = 999;",
			"*** Update File: missing.ts",
			"@@ -1 @@",
			"-nope",
			"+yes",
			"*** End Patch",
		].join("\n");
		await expect(
			tool.execute("tc-rollback", { patch: failingBatch }, undefined, undefined, {} as never),
		).rejects.toThrow();
		expect(readFileSync(join(dir, "keep.ts"), "utf8")).toBe("export const keep = 1;\n");
	});
});
