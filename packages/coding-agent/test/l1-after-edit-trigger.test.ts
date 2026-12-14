import { describe, expect, it, vi } from "vitest";
import {
	countChangedLinesFromToolInput,
	createL1AfterEditExtension,
	extractEditedPaths,
	HARNESS_L1_TRIGGER_EVENT,
	isL1AfterEditEnabled,
	L1_AFTER_EDIT_ENV,
	L1AfterEditTracker,
} from "../src/core/l1-after-edit-trigger.ts";

describe("L1 After-Edit Verification Trigger", () => {
	it("respects opt-in env precedence and registers zero handlers when disabled (G0 parity)", () => {
		expect(isL1AfterEditEnabled({})).toBe(false);
		expect(isL1AfterEditEnabled({ [L1_AFTER_EDIT_ENV]: "1" })).toBe(true);
		expect(isL1AfterEditEnabled({ OMK_HARNESS_V32: "1" })).toBe(true);
		expect(isL1AfterEditEnabled({ OMK_HARNESS_V32: "1", [L1_AFTER_EDIT_ENV]: "0" })).toBe(false);

		const on = vi.fn();
		createL1AfterEditExtension({ env: {} })({ on } as never);
		expect(on).not.toHaveBeenCalled();
	});

	it("triggers on cumulative 2 edits or > 40 changed lines across edit dialects and resets cleanly", () => {
		const tracker = new L1AfterEditTracker();
		expect(tracker.recordEdit(["src/a.ts"], 10)).toMatchObject({ triggered: false, editCount: 1, changedLines: 10 });
		expect(tracker.recordEdit(["src/b.ts"], 5)).toMatchObject({
			triggered: true,
			reason: "edit_count",
			editCount: 2,
			touchedFiles: ["src/a.ts", "src/b.ts"],
		});
		tracker.reset();
		expect(tracker.recordEdit(["src/c.ts"], 41)).toMatchObject({
			triggered: true,
			reason: "changed_lines",
			changedLines: 41,
		});

		expect(countChangedLinesFromToolInput("write", { path: "a.ts", content: "1\n2\n3" })).toBe(3);
		expect(
			countChangedLinesFromToolInput("apply_patch", {
				patch: "*** Begin Patch\n*** Update File: src/x.ts\n@@ -1 @@\n-old\n+new1\n+new2\n*** End Patch",
			}),
		).toBe(3);
		expect(
			extractEditedPaths("apply_patch", {
				patch: "*** Begin Patch\n*** Update File: src/x.ts\n*** Add File: src/y.ts\n*** End Patch",
			}),
		).toEqual(["src/x.ts", "src/y.ts"]);
	});

	it("appends lightweight diagnostics and related tests onto tool_result when threshold fires", async () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const emit = vi.fn();
		const appendEntry = vi.fn();
		const runDiagnostics = vi.fn(async () => ({
			lines: [
				{
					language: "typescript",
					path: "/repo/src/a.ts",
					line: 12,
					column: 4,
					severity: "error" as const,
					message: "Type mismatch",
				},
			],
		}));
		const findRelatedTests = vi.fn(() => ["test/a.test.ts"]);

		createL1AfterEditExtension({
			env: { [L1_AFTER_EDIT_ENV]: "1" },
			runDiagnostics,
			findRelatedTests,
		})({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
			events: { emit },
			appendEntry,
		} as never);

		const onCall = handlers.get("tool_call")!;
		const onResult = handlers.get("tool_result")!;

		onCall({ toolCallId: "c1", toolName: "edit", input: { path: "src/a.ts", oldText: "a", newText: "b" } }, {});
		const first = await onResult(
			{ toolCallId: "c1", toolName: "edit", isError: false, content: [{ type: "text", text: "ok" }] },
			{ cwd: "/repo" },
		);
		expect(first).toBeUndefined();

		onCall(
			{ toolCallId: "c2", toolName: "str_replace", input: { path: "src/a.ts", old_string: "b", new_string: "c" } },
			{},
		);
		const second = (await onResult(
			{ toolCallId: "c2", toolName: "str_replace", isError: false, content: [{ type: "text", text: "ok" }] },
			{ cwd: "/repo" },
		)) as { content: Array<{ type: string; text: string }> };

		expect(runDiagnostics).toHaveBeenCalledTimes(1);
		expect(emit).toHaveBeenCalledWith(
			HARNESS_L1_TRIGGER_EVENT,
			expect.objectContaining({ reason: "edit_count", diagnosticCount: 1, relatedTests: ["test/a.test.ts"] }),
		);
		expect(appendEntry).toHaveBeenCalledWith("l1_after_edit_check", expect.objectContaining({ diagnosticCount: 1 }));
		const combined = second.content.map((b) => b.text).join("\n");
		expect(combined).toContain("L1 after-edit check (edit_count): 1 diagnostic(s)");
		expect(combined).toContain("src/a.ts:12:4 [error] Type mismatch");
		expect(combined).toContain("test/a.test.ts");
	});
});
