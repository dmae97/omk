import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createWplPreToolGuardExtension,
	HARNESS_WPL_GUARD_EVENT,
	isWplToolGuardEnabled,
	WPL_POLICY_PATH_ENV,
	WPL_TOOL_GUARD_ENV,
} from "../src/core/wpl-pre-tool-guard-extension.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "omk-wpl-guard-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("WPL Pre-Tool Guard extension", () => {
	it("registers zero handlers when disabled (G0 parity)", () => {
		expect(isWplToolGuardEnabled({})).toBe(false);
		expect(isWplToolGuardEnabled({ [WPL_TOOL_GUARD_ENV]: "1" })).toBe(true);
		expect(isWplToolGuardEnabled({ OMK_HARNESS_V32: "1" })).toBe(true);
		expect(isWplToolGuardEnabled({ OMK_HARNESS_V32: "1", [WPL_TOOL_GUARD_ENV]: "0" })).toBe(false);

		const on = vi.fn();
		createWplPreToolGuardExtension({ env: {} })({ on } as never);
		expect(on).not.toHaveBeenCalled();
	});

	it("blocks forbidden_globs, outside allowed_paths, max_turns, and max_wall_sec before OS sandbox", () => {
		const dir = makeTempDir();
		const policyPath = join(dir, "work-packet.json");
		writeFileSync(
			policyPath,
			JSON.stringify({
				allowed_paths: ["src/**"],
				forbidden_globs: ["**/*.env*", ".git/**"],
				max_turns: 2,
				max_wall_sec: 60,
			}),
			"utf8",
		);

		let now = 1_000;
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const emit = vi.fn();
		createWplPreToolGuardExtension({
			env: { [WPL_TOOL_GUARD_ENV]: "1", [WPL_POLICY_PATH_ENV]: policyPath },
			cwd: dir,
			nowMs: () => now,
		})({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
			events: { emit },
		} as never);

		const onTurn = handlers.get("turn_start")!;
		const onTool = handlers.get("tool_call")!;

		onTurn({}, {});
		expect(onTool({ toolName: "edit", input: { path: "src/app.ts" } }, { cwd: dir })).toBeUndefined();
		expect(onTool({ toolName: "read", input: { path: "README.md" } }, { cwd: dir })).toBeUndefined();

		const outside = onTool({ toolName: "write", input: { path: "package.json" } }, { cwd: dir }) as {
			block: boolean;
			reason: string;
		};
		expect(outside.block).toBe(true);
		expect(outside.reason).toContain("outside allowed_paths");

		const forbidden = onTool({ toolName: "read", input: { path: "config/.env.prod" } }, { cwd: dir }) as {
			block: boolean;
			reason: string;
		};
		expect(forbidden.block).toBe(true);
		expect(forbidden.reason).toContain("forbidden_globs");

		onTurn({}, {});
		onTurn({}, {});
		const turnBlocked = onTool({ toolName: "edit", input: { path: "src/app.ts" } }, { cwd: dir }) as {
			block: boolean;
			reason: string;
		};
		expect(turnBlocked.block).toBe(true);
		expect(turnBlocked.reason).toContain("max_turns");
		expect(emit).toHaveBeenCalledWith(HARNESS_WPL_GUARD_EVENT, expect.objectContaining({ toolName: "edit" }));

		now = 100_000;
		const wallHandlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		createWplPreToolGuardExtension({
			env: { [WPL_TOOL_GUARD_ENV]: "1" },
			cwd: dir,
			policy: { max_wall_sec: 5 },
			nowMs: () => now,
		})({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => wallHandlers.set(name, fn),
			events: { emit: vi.fn() },
		} as never);
		now = 106_000;
		const wallBlocked = wallHandlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "ls" } },
			{ cwd: dir },
		) as {
			block: boolean;
			reason: string;
		};
		expect(wallBlocked.block).toBe(true);
		expect(wallBlocked.reason).toContain("max_wall_sec");
	});

	it("fails closed on malformed policy JSON and inspects bash command path tokens against forbidden_globs", () => {
		const dir = makeTempDir();
		const badPolicy = join(dir, "bad.json");
		writeFileSync(badPolicy, "{ invalid json", "utf8");
		const badHandlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		createWplPreToolGuardExtension({
			env: { [WPL_TOOL_GUARD_ENV]: "1", [WPL_POLICY_PATH_ENV]: badPolicy },
			cwd: dir,
		})({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => badHandlers.set(name, fn),
			events: { emit: vi.fn() },
		} as never);
		const failClosed = badHandlers.get("tool_call")!(
			{ toolName: "read", input: { path: "src/a.ts" } },
			{ cwd: dir },
		) as {
			block: boolean;
			reason: string;
		};
		expect(failClosed.block).toBe(true);
		expect(failClosed.reason).toContain("fail-closed");

		const bashHandlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		createWplPreToolGuardExtension({
			env: { [WPL_TOOL_GUARD_ENV]: "1" },
			cwd: dir,
			policy: { forbidden_globs: ["**/*.env*", ".git/**"] },
		})({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => bashHandlers.set(name, fn),
			events: { emit: vi.fn() },
		} as never);
		const bashBlocked = bashHandlers.get("tool_call")!(
			{ toolName: "bash", input: { command: "cat config/.env.prod" } },
			{ cwd: dir },
		) as { block: boolean; reason: string };
		expect(bashBlocked.block).toBe(true);
		expect(bashBlocked.reason).toContain("forbidden_globs");
	});
});
