import { describe, expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionAPI, ExtensionContext } from "../src/core/extensions/types.ts";
import {
	DEFAULT_CIRCUIT_EXEMPT_TOOLS,
	DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
	isToolCircuitBreakerEnabled,
	resolveCircuitFailureThreshold,
	TOOL_CIRCUIT_BREAKER_ENV,
	TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV,
	ToolCircuitBreaker,
} from "../src/core/tool-circuit-breaker.ts";
import { createToolCircuitBreakerExtension } from "../src/core/tool-circuit-breaker-extension.ts";

interface CapturedHandler {
	event: string;
	handler: (event: never, ctx: never) => unknown;
}

function createExtensionHarness() {
	const handlers: CapturedHandler[] = [];
	const events = createEventBus();
	const omk = {
		events,
		on: (event: string, handler: CapturedHandler["handler"]) => {
			handlers.push({ event, handler });
		},
		sendMessage: () => {},
		sendUserMessage: () => {},
		registerCommand: () => {},
	} as unknown as ExtensionAPI;
	const fire = (event: string, payload: unknown, ctx?: Partial<ExtensionContext>) =>
		handlers.filter((entry) => entry.event === event).map((entry) => entry.handler(payload as never, ctx as never));
	return { handlers, omk, fire };
}

describe("ToolCircuitBreaker env helpers", () => {
	it("enables only when OMK_TOOL_CIRCUIT_BREAKER=1", () => {
		expect(isToolCircuitBreakerEnabled({})).toBe(false);
		expect(isToolCircuitBreakerEnabled({ [TOOL_CIRCUIT_BREAKER_ENV]: "0" })).toBe(false);
		expect(isToolCircuitBreakerEnabled({ [TOOL_CIRCUIT_BREAKER_ENV]: "true" })).toBe(false);
		expect(isToolCircuitBreakerEnabled({ [TOOL_CIRCUIT_BREAKER_ENV]: "1" })).toBe(true);
		expect(isToolCircuitBreakerEnabled({ [TOOL_CIRCUIT_BREAKER_ENV]: " 1 " })).toBe(true);
	});

	it("parses and clamps OMK_TOOL_CIRCUIT_BREAKER_THRESHOLD to [2, 20]", () => {
		expect(resolveCircuitFailureThreshold({})).toBe(DEFAULT_CIRCUIT_FAILURE_THRESHOLD);
		expect(resolveCircuitFailureThreshold({ [TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]: "abc" })).toBe(
			DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
		);
		expect(resolveCircuitFailureThreshold({ [TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]: "0" })).toBe(
			DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
		);
		expect(resolveCircuitFailureThreshold({ [TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]: "-3" })).toBe(
			DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
		);
		expect(resolveCircuitFailureThreshold({ [TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]: "3.5" })).toBe(
			DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
		);
		expect(resolveCircuitFailureThreshold({ [TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]: "1" })).toBe(2);
		expect(resolveCircuitFailureThreshold({ [TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]: "7" })).toBe(7);
		expect(resolveCircuitFailureThreshold({ [TOOL_CIRCUIT_BREAKER_THRESHOLD_ENV]: "99" })).toBe(20);
	});
});

describe("ToolCircuitBreaker state machine", () => {
	it("opens after consecutive failures across varying errors and blocks immediately", () => {
		let nowMs = 1_000;
		const breaker = new ToolCircuitBreaker({
			failureThreshold: 4,
			cooldownMs: 30_000,
			cooldownTurns: 2,
			now: () => nowMs,
		});

		for (let i = 1; i <= 3; i += 1) {
			expect(breaker.beforeCall("mcp_github__search")).toEqual({ allowed: true, state: "closed" });
			const snap = breaker.recordFailure(
				"mcp_github__search",
				`[2026-12-08T10:00:0${i}Z] ECONNREFUSED /tmp/req-${i}.json:12:4`,
			);
			expect(snap?.state).toBe("closed");
			expect(snap?.consecutiveFailures).toBe(i);
		}

		const opened = breaker.recordFailure("mcp_github__search", "2026-12-08T10:00:09Z ECONNREFUSED 0xdeadbeef");
		expect(opened).toMatchObject({
			toolName: "mcp_github__search",
			state: "open",
			consecutiveFailures: 4,
			cooldownMs: 30_000,
		});
		expect(opened?.lastError).toBe("<ts> econnrefused 0x");

		nowMs += 5_000;
		const blocked = breaker.beforeCall("mcp_github__search");
		expect(blocked.allowed).toBe(false);
		if (!blocked.allowed) {
			expect(blocked.state).toBe("open");
			expect(blocked.retryAfterMs).toBe(25_000);
			expect(blocked.consecutiveFailures).toBe(4);
			expect(blocked.lastError).toBe("<ts> econnrefused 0x");
			expect(blocked.reason).toContain("mcp_github__search");
		}

		expect(breaker.beforeCall("mcp_slack__post")).toEqual({ allowed: true, state: "closed" });
	});

	it("exempts built-in core tools from circuit opening", () => {
		const breaker = new ToolCircuitBreaker({ failureThreshold: 2 });
		for (const tool of DEFAULT_CIRCUIT_EXEMPT_TOOLS) {
			for (let i = 0; i < 5; i += 1) {
				expect(breaker.recordFailure(tool, "command failed")).toBeUndefined();
			}
			expect(breaker.snapshot(tool)).toBeUndefined();
			expect(breaker.beforeCall(tool)).toEqual({ allowed: true, state: "closed" });
		}
	});

	it("transitions open -> half-open on cooldown time, blocks concurrent stampedes, and closes on probe success", () => {
		let nowMs = 10_000;
		const breaker = new ToolCircuitBreaker({
			failureThreshold: 2,
			cooldownMs: 10_000,
			cooldownTurns: 99,
			now: () => nowMs,
		});

		breaker.recordFailure("mcp_db__query", "timeout 1");
		breaker.recordFailure("mcp_db__query", "timeout 2");
		expect(breaker.beforeCall("mcp_db__query").allowed).toBe(false);

		nowMs += 10_000;
		expect(breaker.beforeCall("mcp_db__query")).toEqual({ allowed: true, state: "half-open", probe: true });
		expect(breaker.snapshot("mcp_db__query")?.state).toBe("half-open");

		const concurrent = breaker.beforeCall("mcp_db__query");
		expect(concurrent.allowed).toBe(false);
		if (!concurrent.allowed) {
			expect(concurrent.state).toBe("open");
			expect(concurrent.reason).toContain("probe already in flight");
		}

		breaker.recordSuccess("mcp_db__query");
		expect(breaker.snapshot("mcp_db__query")).toBeUndefined();
		expect(breaker.beforeCall("mcp_db__query")).toEqual({ allowed: true, state: "closed" });
	});

	it("transitions open -> half-open after cooldownTurns even before cooldownMs elapses", () => {
		const nowMs = 5_000;
		const breaker = new ToolCircuitBreaker({
			failureThreshold: 2,
			cooldownMs: 300_000,
			cooldownTurns: 2,
			now: () => nowMs,
		});

		breaker.recordFailure("mcp_api__fetch", "502 bad gateway");
		breaker.recordFailure("mcp_api__fetch", "502 bad gateway");
		expect(breaker.beforeCall("mcp_api__fetch").allowed).toBe(false);

		breaker.onTurnEnd();
		expect(breaker.beforeCall("mcp_api__fetch").allowed).toBe(false);

		breaker.onTurnEnd();
		expect(breaker.beforeCall("mcp_api__fetch")).toEqual({ allowed: true, state: "half-open", probe: true });
	});

	it("doubles cooldown on failed half-open probes up to maxCooldownMs", () => {
		let nowMs = 0;
		const breaker = new ToolCircuitBreaker({
			failureThreshold: 2,
			cooldownMs: 1_000,
			maxCooldownMs: 4_000,
			cooldownTurns: Number.POSITIVE_INFINITY,
			now: () => nowMs,
		});

		breaker.recordFailure("mcp_ext__run", "err 1");
		breaker.recordFailure("mcp_ext__run", "err 2");
		expect(breaker.snapshot("mcp_ext__run")?.cooldownMs).toBe(1_000);

		nowMs += 1_000;
		expect(breaker.beforeCall("mcp_ext__run")).toEqual({ allowed: true, state: "half-open", probe: true });
		expect(breaker.recordFailure("mcp_ext__run", "err 3")?.cooldownMs).toBe(2_000);

		nowMs += 1_500;
		expect(breaker.beforeCall("mcp_ext__run").allowed).toBe(false);
		nowMs += 500;
		expect(breaker.beforeCall("mcp_ext__run")).toEqual({ allowed: true, state: "half-open", probe: true });
		expect(breaker.recordFailure("mcp_ext__run", "err 4")?.cooldownMs).toBe(4_000);

		nowMs += 4_000;
		expect(breaker.beforeCall("mcp_ext__run")).toEqual({ allowed: true, state: "half-open", probe: true });
		expect(breaker.recordFailure("mcp_ext__run", "err 5")?.cooldownMs).toBe(4_000);
	});
});

describe("createToolCircuitBreakerExtension", () => {
	it("registers zero handlers when OMK_TOOL_CIRCUIT_BREAKER is unset (G0 parity)", async () => {
		const bus = createEventBus();
		const offExt = await loadExtensionFromFactory(
			createToolCircuitBreakerExtension({ env: {} }),
			process.cwd(),
			bus,
			createExtensionRuntime(),
			"<test:circuit-off>",
		);
		expect(offExt.handlers.size).toBe(0);
		expect(offExt.commands.size).toBe(0);

		const onExt = await loadExtensionFromFactory(
			createToolCircuitBreakerExtension({ env: { [TOOL_CIRCUIT_BREAKER_ENV]: "1" } }),
			process.cwd(),
			bus,
			createExtensionRuntime(),
			"<test:circuit-on>",
		);
		expect(onExt.handlers.get("tool_call")?.length).toBe(1);
		expect(onExt.handlers.get("tool_result")?.length).toBe(1);
		expect(onExt.handlers.get("turn_end")?.length).toBe(1);
	});

	it("blocks failing MCP tools across varying args, recovers after turns, and resets on user input", () => {
		const harness = createExtensionHarness();
		const breaker = new ToolCircuitBreaker({
			failureThreshold: 3,
			cooldownMs: 60_000,
			cooldownTurns: 2,
			now: () => 1_000,
		});
		createToolCircuitBreakerExtension({
			breaker,
			env: { [TOOL_CIRCUIT_BREAKER_ENV]: "1" },
		})(harness.omk);

		for (let i = 1; i <= 3; i += 1) {
			const call = { type: "tool_call", toolCallId: `c-${i}`, toolName: "mcp_search__query", input: { q: `v${i}` } };
			expect(harness.fire("tool_call", call)).toEqual([undefined]);
			harness.fire("tool_result", {
				type: "tool_result",
				toolCallId: `c-${i}`,
				toolName: "mcp_search__query",
				input: call.input,
				content: [{ type: "text", text: `HTTP 503 attempt ${i}` }],
				isError: true,
				details: undefined,
			});
		}

		const blockedResult = harness.fire("tool_call", {
			type: "tool_call",
			toolCallId: "c-4",
			toolName: "mcp_search__query",
			input: { q: "v4" },
		})[0];
		expect(blockedResult).toMatchObject({ block: true });

		harness.fire("tool_result", {
			type: "tool_result",
			toolCallId: "c-4",
			toolName: "mcp_search__query",
			input: { q: "v4" },
			content: [{ type: "text", text: "blocked" }],
			isError: true,
			details: undefined,
		});
		expect(breaker.snapshot("mcp_search__query")?.consecutiveFailures).toBe(3);

		for (let i = 0; i < 4; i += 1) {
			const bashCall = { type: "tool_call", toolCallId: `b-${i}`, toolName: "bash", input: { command: `cmd ${i}` } };
			expect(harness.fire("tool_call", bashCall)).toEqual([undefined]);
			harness.fire("tool_result", {
				type: "tool_result",
				toolCallId: `b-${i}`,
				toolName: "bash",
				input: bashCall.input,
				content: [{ type: "text", text: "exit 1" }],
				isError: true,
				details: undefined,
			});
		}

		harness.fire("input", { type: "input", text: "auto steer", source: "extension" });
		expect(
			harness.fire("tool_call", {
				type: "tool_call",
				toolCallId: "c-5",
				toolName: "mcp_search__query",
				input: { q: "v5" },
			})[0],
		).toMatchObject({ block: true });

		harness.fire("turn_end", { type: "turn_end", turnIndex: 1, message: {}, toolResults: [] });
		harness.fire("turn_end", { type: "turn_end", turnIndex: 2, message: {}, toolResults: [] });

		expect(
			harness.fire("tool_call", {
				type: "tool_call",
				toolCallId: "c-probe",
				toolName: "mcp_search__query",
				input: { q: "probe" },
			}),
		).toEqual([undefined]);
		expect(
			harness.fire("tool_call", {
				type: "tool_call",
				toolCallId: "c-stampede",
				toolName: "mcp_search__query",
				input: { q: "stampede" },
			})[0],
		).toMatchObject({ block: true });

		harness.fire("tool_result", {
			type: "tool_result",
			toolCallId: "c-probe",
			toolName: "mcp_search__query",
			input: { q: "probe" },
			content: [{ type: "text", text: "still 503" }],
			isError: true,
			details: undefined,
		});
		expect(breaker.snapshot("mcp_search__query")?.state).toBe("open");

		harness.fire("input", { type: "input", text: "try again now", source: "interactive" });
		expect(breaker.snapshot("mcp_search__query")).toBeUndefined();
		expect(
			harness.fire("tool_call", {
				type: "tool_call",
				toolCallId: "c-reset",
				toolName: "mcp_search__query",
				input: { q: "fresh" },
			}),
		).toEqual([undefined]);

		breaker.recordFailure("mcp_search__query", "err");
		harness.fire("session_start", { type: "session_start" });
		expect(breaker.snapshot("mcp_search__query")).toBeUndefined();
	});
});
