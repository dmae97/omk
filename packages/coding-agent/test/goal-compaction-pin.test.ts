import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOAL_PIN_CUSTOM_TYPE } from "../src/core/extensions/builtin/goal-compaction-pin.ts";
import goalController from "../src/core/extensions/builtin/goal-controller.ts";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "../src/core/extensions/types.ts";

const roots: string[] = [];

function setup() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "omk-goal-pin-")));
	roots.push(cwd);
	execFileSync("git", ["init", "-q"], { cwd });
	writeFileSync(join(cwd, "app.txt"), "v1\n");
	const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
	git("-c", "user.email=pin@test.invalid", "-c", "user.name=pin", "-c", "commit.gpgsign=false", "add", ".");
	git(
		"-c",
		"user.email=pin@test.invalid",
		"-c",
		"user.name=pin",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"init",
	);
	const commands = new Map<string, RegisteredCommand>();
	const handlers = new Map<string, (event: never, ctx: never) => unknown>();
	const sent: Array<{ customType: string; content: unknown; display: boolean }> = [];
	const omk = {
		registerCommand: (name: string, command: RegisteredCommand) => commands.set(name, command),
		on: (event: string, handler: (event: never, ctx: never) => unknown) => handlers.set(event, handler),
		appendEntry: () => {},
		sendUserMessage: () => {},
		sendMessage: (message: { customType: string; content: unknown; display: boolean }) => sent.push(message),
	} as unknown as ExtensionAPI;
	goalController(omk);
	const ctx = {
		cwd,
		hasUI: false,
		ui: { notify: () => {}, confirm: async () => false },
		isIdle: () => true,
		hasPendingMessages: () => false,
	} as unknown as ExtensionCommandContext;
	return {
		goal: (args: string) => commands.get("goal")?.handler(args, ctx),
		compact: () => handlers.get("session_compact")?.({ type: "session_compact" } as never, ctx as never),
		sent,
	};
}

beforeEach(() => {
	vi.stubEnv("OMK_BASH_SANDBOX", "off");
	vi.stubEnv("OMK_GOAL_AUTONOMY", "0");
	vi.stubEnv("OMK_EVIDENCE_LIFECYCLE", "0");
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("goal pin after compaction", () => {
	it("restates the active objective and approved check verbatim after each compaction", async () => {
		const h = setup();
		await h.goal("Ship the app without touching auth");
		await h.goal("verify --lock app.txt grep -q v1 app.txt");

		await h.compact();
		await h.compact();

		expect(h.sent).toHaveLength(2);
		expect(h.sent[0]).toMatchObject({ customType: GOAL_PIN_CUSTOM_TYPE, display: false });
		expect(h.sent[0]?.content).toContain("objective: Ship the app without touching auth");
		expect(h.sent[0]?.content).toContain("acceptance check: `grep -q v1 app.txt` (1 locked files)");
	});

	it("pins nothing without an active goal", async () => {
		const h = setup();
		await h.compact();
		await h.goal("Ship it");
		await h.goal("pause");
		await h.compact();
		expect(h.sent).toEqual([]);
	});
});
