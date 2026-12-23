import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
	createAutoEscalationExtension,
	evaluateLoopAction,
	extractHunksFromToolArgs,
	HARNESS_ESCALATION_EVENT,
	normalizeVerifySignature,
	StallEscalationController,
	type TurnTelemetry,
} from "../src/core/harness-loop/index.ts";
import { HANDOFF_PACKET_MAX_TOKENS } from "../src/core/tool-morphing/index.ts";

function makeTurn(overrides: Partial<TurnTelemetry> = {}): TurnTelemetry {
	return {
		turnId: 1,
		providerFamily: "claude-glm-kimi",
		touchedHunks: [],
		verifyExitCode: null,
		normalizedStderrTopFrames: "",
		parseOrToolError: false,
		...overrides,
	};
}

describe("Stall-Entropy evaluator and auto-escalation controller", () => {
	it("normalizes volatile hex addresses and timestamps to stable error signatures", () => {
		const a = normalizeVerifySignature(
			"2026-12-14T08:00:01.123Z Error: mismatch at 0x7fffa01b\n  at parse (src/a.ts:12:4)",
		);
		const b = normalizeVerifySignature(
			"2026-12-14T09:15:22.999Z Error: mismatch at 0x0000cafe\n  at parse (src/a.ts:12:4)",
		);
		expect(a).toBe(b);
		expect(a).toMatch(/^[0-9a-f]{16}$/);
	});

	it("gives the same failure the same signature however long the run took", () => {
		const output = (file: string, test: string) =>
			` ❯ test/a.test.ts (2 tests | 1 failed) ${file}\n     × reports an error ${test}\nAssertionError: expected 2 to be 3\n    at test/a.test.ts:5:3`;

		expect(normalizeVerifySignature(output("42ms", "12ms"))).toBe(normalizeVerifySignature(output("1.58s", "3 ms")));
		expect(normalizeVerifySignature("1 failed: expected 2 to be 3")).not.toBe(
			normalizeVerifySignature("1 failed: expected 2 to be 4"),
		);
	});

	it("returns REJECT_REWARD_HACK when exit 0 has tampered diff audit metrics", () => {
		const history = [makeTurn({ turnId: 1, verifyExitCode: 0 })];
		expect(
			evaluateLoopAction(history, {
				netTestAssertionsDelta: -1,
				addedSkipMarkers: 0,
				addedEmptyCatchBlocks: 0,
				addedProcessExitZero: 0,
			}),
		).toBe("REJECT_REWARD_HACK");

		expect(
			evaluateLoopAction(history, {
				netTestAssertionsDelta: 0,
				addedSkipMarkers: 0,
				addedEmptyCatchBlocks: 1,
				addedProcessExitZero: 0,
			}),
		).toBe("REJECT_REWARD_HACK");
	});

	it("triggers ESCALATE_HANDOFF on EditThrash >= 0.50, ParseFailStreak >= 2, and VerifyStall == 2, then SPAWN_WORKTREE_RACE at 3", () => {
		const thrashHistory = [
			makeTurn({ turnId: 1, touchedHunks: ["src/a.ts:10-20"] }),
			makeTurn({ turnId: 2, touchedHunks: ["src/a.ts:10-20"] }),
			makeTurn({ turnId: 3, touchedHunks: ["src/b.ts:1-5"] }),
			makeTurn({ turnId: 4, touchedHunks: ["src/a.ts:10-20"] }),
		];
		expect(evaluateLoopAction(thrashHistory)).toBe("ESCALATE_HANDOFF");

		const parseFailHistory = [
			makeTurn({ turnId: 1, parseOrToolError: true }),
			makeTurn({ turnId: 2, parseOrToolError: true }),
		];
		expect(evaluateLoopAction(parseFailHistory)).toBe("ESCALATE_HANDOFF");

		const err = "AssertionError: expected 1 to equal 2\n  at test (test/x.test.ts:5:3)";
		const stall2 = [
			makeTurn({ turnId: 1, verifyExitCode: 1, normalizedStderrTopFrames: err }),
			makeTurn({ turnId: 2, verifyExitCode: 1, normalizedStderrTopFrames: err }),
		];
		expect(evaluateLoopAction(stall2)).toBe("ESCALATE_HANDOFF");

		const stall3 = [...stall2, makeTurn({ turnId: 3, verifyExitCode: 1, normalizedStderrTopFrames: err })];
		expect(evaluateLoopAction(stall3)).toBe("SPAWN_WORKTREE_RACE");
	});

	it("escalates with a bounded Handoff Packet and de-escalates as soon as error signature changes", () => {
		const controller = new StallEscalationController({
			workerModel: { provider: "zai", id: "glm-5.3-flash" },
			escalationModel: { provider: "openai-codex", id: "gpt-5.3-codex" },
			maxEscalatedTurns: 2,
		});

		const errA = "TypeError: Cannot read properties of undefined\n  at resolve (src/core.ts:18:9)";
		const step1 = controller.recordTurn(makeTurn({ turnId: 1, verifyExitCode: 1, normalizedStderrTopFrames: errA }));
		expect(step1.kind).toBe("stay");
		expect(controller.activeModel.id).toBe("glm-5.3-flash");

		const step2 = controller.recordTurn(makeTurn({ turnId: 2, verifyExitCode: 1, normalizedStderrTopFrames: errA }), {
			goalInvariants: ["npm test passes"],
			gitDiffStat: " src/core.ts | 4 ++--",
			rawHistoryTokens: 20_000,
		});
		expect(step2.kind).toBe("escalate");
		if (step2.kind === "escalate") {
			expect(step2.toModel.id).toBe("gpt-5.3-codex");
			expect(step2.packet.estimatedTokens).toBeLessThanOrEqual(HANDOFF_PACKET_MAX_TOKENS);
			expect(step2.remainingEscalatedTurns).toBe(2);
		}
		expect(controller.activeModel.id).toBe("gpt-5.3-codex");

		const errB = "AssertionError: expected status 200\n  at handler (src/http.ts:41:2)";
		const step3 = controller.recordTurn(
			makeTurn({ turnId: 3, providerFamily: "codex", verifyExitCode: 1, normalizedStderrTopFrames: errB }),
		);
		expect(step3.kind).toBe("deescalate");
		if (step3.kind === "deescalate") {
			expect(step3.reason).toBe("signature_changed");
			expect(step3.toModel.id).toBe("glm-5.3-flash");
		}
		expect(controller.activeModel.id).toBe("glm-5.3-flash");
	});

	it("registers zero handlers when flag is off (G0 parity) and emits escalation events when enabled", () => {
		const offOn = vi.fn();
		createAutoEscalationExtension({ env: {} })({ on: offOn } as never);
		expect(offOn).not.toHaveBeenCalled();

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const emit = vi.fn();
		const appendEntry = vi.fn();
		const sendMessage = vi.fn();
		createAutoEscalationExtension({ env: { OMK_AUTO_ESCALATION: "1" } })({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
			events: { emit },
			appendEntry,
			sendMessage,
		} as never);

		const onResult = handlers.get("tool_result");
		const onTurnEnd = handlers.get("turn_end");
		expect(onResult).toBeDefined();
		expect(onTurnEnd).toBeDefined();

		for (let i = 0; i < 2; i += 1) {
			onResult?.(
				{ toolName: "edit", isError: true, content: [{ type: "text", text: "Target oldText not found" }] },
				{},
			);
			onTurnEnd?.({}, { model: { provider: "zai", id: "glm-5.3-flash" } });
		}
		expect(emit).toHaveBeenCalledWith(HARNESS_ESCALATION_EVENT, expect.objectContaining({ kind: "escalate" }));
		expect(appendEntry).toHaveBeenCalledWith("harness_escalation", expect.objectContaining({ kind: "escalate" }));
		expect(sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ content: expect.stringContaining("2 edits in a row were rejected") }),
			{ deliverAs: "steer" },
		);
	});

	it("resets verify stall streak on exit 0, exits racing cleanly on pass, and extracts hunks across edit dialects", () => {
		const err = "AssertionError: boom\n  at fn (src/x.ts:9:2)";
		const cleared = [
			makeTurn({ turnId: 1, verifyExitCode: 1, normalizedStderrTopFrames: err }),
			makeTurn({ turnId: 2, verifyExitCode: 1, normalizedStderrTopFrames: err }),
			makeTurn({ turnId: 3, verifyExitCode: 0, normalizedStderrTopFrames: "" }),
			makeTurn({ turnId: 4, verifyExitCode: 1, normalizedStderrTopFrames: err }),
		];
		expect(evaluateLoopAction(cleared)).toBe("CONTINUE");

		const controller = new StallEscalationController({
			workerModel: { provider: "zai", id: "glm-5.3-flash" },
			escalationModel: { provider: "openai-codex", id: "gpt-5.3-codex" },
		});
		controller.recordTurn(makeTurn({ turnId: 1, verifyExitCode: 1, normalizedStderrTopFrames: err }));
		controller.recordTurn(makeTurn({ turnId: 2, verifyExitCode: 1, normalizedStderrTopFrames: err }));
		const race = controller.recordTurn(makeTurn({ turnId: 3, verifyExitCode: 1, normalizedStderrTopFrames: err }));
		expect(race.kind).toBe("spawn_worktree_race");
		const recovered = controller.recordTurn(makeTurn({ turnId: 4, verifyExitCode: 0 }));
		expect(recovered.kind).toBe("deescalate");
		expect(controller.snapshot().phase).toBe("worker");

		expect(extractHunksFromToolArgs("str_replace", { path: "src/a.ts", old_string: "a", start_line: 12 })).toEqual([
			"src/a.ts:12-12",
		]);
		expect(
			extractHunksFromToolArgs("apply_patch", {
				patch: "*** Begin Patch\n*** Update File: src/b.ts\n@@ -1 @@\n-a\n+b\n*** End Patch",
			})[0],
		).toMatch(/^src\/b\.ts:sig-[0-9a-f]{8}$/);

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const sendMessage = vi.fn();
		const onWorktreeRace = vi.fn();
		createAutoEscalationExtension({
			env: { OMK_PARETO_HARNESS: "1" },
			onWorktreeRace,
		})({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
			events: { emit: vi.fn() },
			appendEntry: vi.fn(),
			sendMessage,
		} as never);

		const onResult = handlers.get("tool_result")!;
		const onTurnEnd = handlers.get("turn_end")!;
		const input = { command: "npm test" };
		for (let i = 0; i < 3; i += 1) {
			onResult({ toolName: "bash", input, isError: true, content: [{ type: "text", text: err }] }, {});
			onTurnEnd({}, { model: { provider: "zai", id: "glm-5.3-flash" } });
		}
		expect(sendMessage).toHaveBeenCalledTimes(1);
		expect(onWorktreeRace).toHaveBeenCalledTimes(1);
		onResult({ toolName: "bash", input, isError: false, content: [{ type: "text", text: "ok" }] }, {});
		onTurnEnd({}, { model: { provider: "zai", id: "glm-5.3-flash" } });
	});

	it("retains no turn and lists a repeated failure once in the handoff packet", async () => {
		setFlagsFromString("--expose-gc");
		const collect = runInNewContext("gc") as () => void;
		const controller = new StallEscalationController({
			workerModel: { provider: "zai", id: "glm-5.3-flash" },
			escalationModel: { provider: "openai-codex", id: "gpt-5.3-codex" },
		});
		const output = `AssertionError: boom\n  at fn (src/x.ts:9:2)\n${"trace ".repeat(2_000)}`;
		let first: TurnTelemetry | undefined = makeTurn({ verifyExitCode: 1, normalizedStderrTopFrames: output });
		const retained = new WeakRef(first);
		controller.recordTurn(first);
		first = undefined;

		const escalated = controller.recordTurn(
			makeTurn({ turnId: 2, verifyExitCode: 1, normalizedStderrTopFrames: output }),
		);
		await new Promise((resolve) => setImmediate(resolve));
		collect();

		expect(retained.deref()).toBeUndefined();
		expect(escalated.kind).toBe("escalate");
		if (escalated.kind === "escalate") {
			const signature = normalizeVerifySignature(output);
			expect(escalated.packet.packetText.split(`- ${signature}:`)).toHaveLength(2);
		}
	});

	it("names the check without its wrappers and describes the stall it advises about", () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const sendMessage = vi.fn();
		createAutoEscalationExtension({ env: { OMK_AUTO_ESCALATION: "1" } })({
			on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
			events: { emit: vi.fn() },
			appendEntry: vi.fn(),
			sendMessage,
		} as never);
		const command = `FOO="a b" timeout 60 pytest -k "x > 1" > out.log 2>&1`;
		for (let i = 0; i < 2; i += 1) {
			const content = [{ type: "text", text: "E assert 1 > 2" }];
			handlers.get("tool_result")?.({ toolName: "bash", input: { command }, isError: true, content }, {});
			handlers.get("turn_end")?.({}, {});
		}
		expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({
			content: expect.stringContaining('`pytest -k "x > 1"` has failed 2 times'),
		});

		const controller = new StallEscalationController({
			workerModel: { provider: "zai", id: "glm-5.3-flash" },
			escalationModel: { provider: "openai-codex", id: "gpt-5.3-codex" },
			maxEscalatedTurns: 1,
		});
		const failing = (turnId: number, ...names: string[]) => ({
			turnId,
			providerFamily: "claude-glm-kimi" as const,
			touchedHunks: [],
			parseOrToolError: false,
			checks: names.map((name) => ({ command: name, passed: false, output: `Error: ${name}` })),
		});
		for (let turnId = 1; turnId <= 3; turnId += 1) controller.recordTurn(failing(turnId, "npm test"));
		controller.recordTurn(failing(4, "npm test", "tsc"));
		const second = controller.recordTurn(failing(5, "npm test", "tsc"));
		expect(second).toMatchObject({
			kind: "escalate",
			command: "tsc",
			diagnostics: { stallCount: 2, verifySignature: normalizeVerifySignature("Error: tsc") },
		});
	});
});
