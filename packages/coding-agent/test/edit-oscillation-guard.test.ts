import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditOscillationExtension } from "../src/core/edit-oscillation-extension.ts";
import {
	EDIT_OSCILLATION_GUARD_ENV,
	EditOscillationGuard,
	formatEditOscillationSteer,
	isEditOscillationGuardEnabled,
} from "../src/core/edit-oscillation-guard.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import { FILE_CHECKPOINTS_ENV } from "../src/core/file-checkpoint-types.ts";

interface CapturedHandler {
	event: string;
	handler: (event: never, ctx: never) => unknown;
}

interface CapturedMessage {
	customType: string;
	content: string;
	display: boolean;
	details?: unknown;
}

function createExtensionHarness() {
	const handlers: CapturedHandler[] = [];
	const messages: CapturedMessage[] = [];
	const events = createEventBus();
	const omk = {
		events,
		on: (event: string, handler: CapturedHandler["handler"]) => {
			handlers.push({ event, handler });
		},
		sendMessage: (message: CapturedMessage) => {
			messages.push(message);
		},
		sendUserMessage: () => {},
		registerCommand: () => {},
	} as unknown as ExtensionAPI;
	const fire = (event: string, payload: unknown, ctx?: Partial<ExtensionContext>) =>
		handlers.filter((entry) => entry.event === event).map((entry) => entry.handler(payload as never, ctx as never));
	return { handlers, messages, omk, fire };
}

describe("EditOscillationGuard pure state machine", () => {
	it("enables only when OMK_EDIT_OSCILLATION_GUARD=1", () => {
		expect(isEditOscillationGuardEnabled({})).toBe(false);
		expect(isEditOscillationGuardEnabled({ [EDIT_OSCILLATION_GUARD_ENV]: "0" })).toBe(false);
		expect(isEditOscillationGuardEnabled({ [EDIT_OSCILLATION_GUARD_ENV]: "1" })).toBe(true);
		expect(isEditOscillationGuardEnabled({ [EDIT_OSCILLATION_GUARD_ENV]: " 1 " })).toBe(true);
	});

	it("detects orig -> B -> orig revert oscillation with cycleLength 2", () => {
		const guard = new EditOscillationGuard();
		guard.seed("/repo/app.ts", "app.ts", "sha-orig");
		expect(guard.recordMutation("/repo/app.ts", "app.ts", "sha-b")).toBeUndefined();
		expect(guard.recordMutation("/repo/app.ts", "app.ts", "sha-orig")).toEqual({
			kind: "revert_oscillation",
			filePath: "app.ts",
			cycleLength: 2,
			editCount: 2,
		});
	});

	it("detects a 3-step cycle A -> B -> C -> A", () => {
		const guard = new EditOscillationGuard();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-a")).toBeUndefined();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-b")).toBeUndefined();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-c")).toBeUndefined();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-a")).toEqual({
			kind: "revert_oscillation",
			filePath: "a.ts",
			cycleLength: 3,
			editCount: 4,
		});
	});

	it("ignores identical no-op writes", () => {
		const guard = new EditOscillationGuard();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-a")).toBeUndefined();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-a")).toBeUndefined();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-b")).toBeUndefined();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-b")).toBeUndefined();
		expect(guard.recordMutation("/repo/a.ts", "a.ts", "sha-a")).toEqual({
			kind: "revert_oscillation",
			filePath: "a.ts",
			cycleLength: 2,
			editCount: 3,
		});
	});

	it("detects file_thrash after 5 distinct mutations with 2 intervening errors and rate-limits re-steers", () => {
		const guard = new EditOscillationGuard();
		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-1")).toBeUndefined();
		guard.recordToolError();
		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-2")).toBeUndefined();
		guard.recordToolError();
		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-3")).toBeUndefined();
		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-4")).toBeUndefined();

		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-5")).toEqual({
			kind: "file_thrash",
			filePath: "x.ts",
			editCount: 5,
			errorCount: 2,
		});

		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-6")).toBeUndefined();
		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-7")).toBeUndefined();
		expect(guard.recordMutation("/repo/x.ts", "x.ts", "sha-8")).toEqual({
			kind: "file_thrash",
			filePath: "x.ts",
			editCount: 8,
			errorCount: 2,
		});
	});

	it("does not trigger file_thrash on 5 clean mutations with zero errors", () => {
		const guard = new EditOscillationGuard();
		for (let i = 1; i <= 8; i += 1) {
			expect(guard.recordMutation("/repo/clean.ts", "clean.ts", `sha-${i}`)).toBeUndefined();
		}
		expect(guard.trackedFileCount).toBe(1);
	});

	it("enforces bounded LRU tracking and clears state on reset", () => {
		const guard = new EditOscillationGuard({ maxFiles: 2 });
		guard.recordMutation("/repo/1.ts", "1.ts", "a1");
		guard.recordMutation("/repo/2.ts", "2.ts", "b1");
		guard.recordMutation("/repo/1.ts", "1.ts", "a2");
		guard.recordMutation("/repo/3.ts", "3.ts", "c1");
		expect(guard.trackedFileCount).toBe(2);
		expect(guard.has("/repo/2.ts")).toBe(false);
		expect(guard.has("/repo/1.ts")).toBe(true);
		expect(guard.has("/repo/3.ts")).toBe(true);

		guard.reset();
		expect(guard.trackedFileCount).toBe(0);
	});

	it("formats steer text with optional /rewind list hint", () => {
		const det = { kind: "revert_oscillation" as const, filePath: "app.ts", cycleLength: 2, editCount: 2 };
		expect(formatEditOscillationSteer(det)).not.toContain("/rewind list");
		expect(formatEditOscillationSteer(det, { fileCheckpointsEnabled: true })).toContain("/rewind list");
	});
});

describe("createEditOscillationExtension", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "omk-edit-osc-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("registers zero handlers when OMK_EDIT_OSCILLATION_GUARD is unset (G0 parity)", async () => {
		const bus = createEventBus();
		const offExt = await loadExtensionFromFactory(
			createEditOscillationExtension({ env: {} }),
			tempDir,
			bus,
			createExtensionRuntime(),
			"<test:osc-off>",
		);
		expect(offExt.handlers.size).toBe(0);
		expect(offExt.commands.size).toBe(0);

		const onExt = await loadExtensionFromFactory(
			createEditOscillationExtension({ env: { [EDIT_OSCILLATION_GUARD_ENV]: "1" } }),
			tempDir,
			bus,
			createExtensionRuntime(),
			"<test:osc-on>",
		);
		expect(onExt.handlers.get("tool_call")?.length).toBe(1);
		expect(onExt.handlers.get("tool_result")?.length).toBe(1);
	});

	it("catches real temp-dir orig -> B -> orig revert cycle and adds /rewind hint when checkpoints are enabled", () => {
		const filePath = join(tempDir, "app.ts");
		writeFileSync(filePath, "export const count = 1;\n");

		const harness = createExtensionHarness();
		createEditOscillationExtension({
			env: {
				[EDIT_OSCILLATION_GUARD_ENV]: "1",
				[FILE_CHECKPOINTS_ENV]: "1",
			},
		})(harness.omk);

		const ctx = { cwd: tempDir };

		expect(
			harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "e-1", toolName: "edit", input: { path: "app.ts" } },
				ctx,
			),
		).toEqual([undefined]);
		writeFileSync(filePath, "export const count = 2;\n");
		harness.fire(
			"tool_result",
			{
				type: "tool_result",
				toolCallId: "e-1",
				toolName: "edit",
				input: { path: "app.ts" },
				content: [{ type: "text", text: "ok" }],
				isError: false,
				details: undefined,
			},
			ctx,
		);
		expect(harness.messages).toHaveLength(0);

		expect(
			harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: "e-2", toolName: "write", input: { path: "./app.ts" } },
				ctx,
			),
		).toEqual([undefined]);
		writeFileSync(filePath, "export const count = 1;\n");
		harness.fire(
			"tool_result",
			{
				type: "tool_result",
				toolCallId: "e-2",
				toolName: "write",
				input: { path: "./app.ts" },
				content: [{ type: "text", text: "ok" }],
				isError: false,
				details: undefined,
			},
			ctx,
		);

		expect(harness.messages).toHaveLength(1);
		expect(harness.messages[0]).toMatchObject({
			customType: "edit-oscillation",
			display: true,
			details: {
				kind: "revert_oscillation",
				filePath: "./app.ts",
				cycleLength: 2,
				editCount: 2,
			},
		});
		expect(harness.messages[0]?.content).toContain("/rewind list");
	});

	it("resets tracked file history on interactive user input and ignores extension input", () => {
		const filePath = join(tempDir, "state.ts");
		writeFileSync(filePath, "v0\n");

		const harness = createExtensionHarness();
		createEditOscillationExtension({ env: { [EDIT_OSCILLATION_GUARD_ENV]: "1" } })(harness.omk);
		const ctx = { cwd: tempDir };

		const applyWrite = (callId: string, text: string) => {
			harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: callId, toolName: "write", input: { path: "state.ts" } },
				ctx,
			);
			writeFileSync(filePath, text);
			harness.fire(
				"tool_result",
				{
					type: "tool_result",
					toolCallId: callId,
					toolName: "write",
					input: { path: "state.ts" },
					content: [{ type: "text", text: "ok" }],
					isError: false,
					details: undefined,
				},
				ctx,
			);
		};

		applyWrite("w-1", "v1\n");
		harness.fire("input", { type: "input", text: "steer", source: "extension" }, ctx);
		applyWrite("w-2", "v0\n");
		expect(harness.messages).toHaveLength(1);
		expect(harness.messages[0]?.content).not.toContain("/rewind list");

		harness.messages.length = 0;
		harness.fire("input", { type: "input", text: "new task", source: "interactive" }, ctx);
		applyWrite("w-3", "v1\n");
		expect(harness.messages).toHaveLength(0);
	});

	it("emits file_thrash steer after 5 edits interleaved with failing bash tool results", () => {
		const filePath = join(tempDir, "thrash.ts");
		writeFileSync(filePath, "v0\n");

		const harness = createExtensionHarness();
		createEditOscillationExtension({ env: { [EDIT_OSCILLATION_GUARD_ENV]: "1" } })(harness.omk);
		const ctx = { cwd: tempDir };

		for (let i = 1; i <= 5; i += 1) {
			harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: `e-${i}`, toolName: "edit", input: { path: "thrash.ts" } },
				ctx,
			);
			writeFileSync(filePath, `v${i}\n`);
			harness.fire(
				"tool_result",
				{
					type: "tool_result",
					toolCallId: `e-${i}`,
					toolName: "edit",
					input: { path: "thrash.ts" },
					content: [{ type: "text", text: "ok" }],
					isError: false,
					details: undefined,
				},
				ctx,
			);
			if (i <= 2) {
				harness.fire(
					"tool_result",
					{
						type: "tool_result",
						toolCallId: `b-${i}`,
						toolName: "bash",
						input: { command: "npm test" },
						content: [{ type: "text", text: "test failed" }],
						isError: true,
						details: undefined,
					},
					ctx,
				);
			}
		}

		expect(harness.messages).toHaveLength(1);
		expect(harness.messages[0]).toMatchObject({
			customType: "edit-oscillation",
			details: {
				kind: "file_thrash",
				filePath: "thrash.ts",
				editCount: 5,
				errorCount: 2,
			},
		});
	});

	it("skips files exceeding maxFileBytes without throwing or steering", () => {
		const filePath = join(tempDir, "large.txt");
		writeFileSync(filePath, "a".repeat(200));

		const harness = createExtensionHarness();
		createEditOscillationExtension({
			env: { [EDIT_OSCILLATION_GUARD_ENV]: "1" },
			maxFileBytes: 64,
		})(harness.omk);
		const ctx = { cwd: tempDir };

		for (const [id, content] of [
			["l-1", "b".repeat(200)],
			["l-2", "a".repeat(200)],
		]) {
			harness.fire(
				"tool_call",
				{ type: "tool_call", toolCallId: id, toolName: "write", input: { path: "large.txt" } },
				ctx,
			);
			writeFileSync(filePath, content);
			harness.fire(
				"tool_result",
				{
					type: "tool_result",
					toolCallId: id,
					toolName: "write",
					input: { path: "large.txt" },
					content: [{ type: "text", text: "ok" }],
					isError: false,
					details: undefined,
				},
				ctx,
			);
		}
		expect(harness.messages).toHaveLength(0);
	});
});
