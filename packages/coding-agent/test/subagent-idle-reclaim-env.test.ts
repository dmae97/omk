import { afterEach, describe, expect, it, vi } from "vitest";
import { laneResult, resolveLaneIdleReclaimMs } from "../examples/extensions/subagent/graph-result.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

const pendingLane = () =>
	laneResult({
		agent: "a",
		agentSource: "unknown",
		task: "t",
		exitCode: 124,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		process: {
			pid: 4242,
			exitCode: 124,
			signal: null,
			reason: "cutoff",
			elapsedMs: 1,
			cleanup: { termSent: true, killSent: true, processGroup: true },
			terminationObserved: false,
			settlement: new Promise<void>(() => {}),
		},
	}) as { reclaim?: unknown; idleReclaim?: { idleMs: number } };

describe("OMK_LANE_IDLE_RECLAIM_MS", () => {
	it.each([
		[undefined, 180_000],
		["", 180_000],
		["5000", 5_000],
		[" 2500 ", 2_500],
		["0", undefined],
		["-1", undefined],
		["abc", undefined],
		["1.5", undefined],
		["1e3", undefined],
		["Infinity", undefined],
		["99999999999999999999", undefined],
	])("resolves %j to %j", (raw, expected) => {
		expect(resolveLaneIdleReclaimMs(raw === undefined ? {} : { OMK_LANE_IDLE_RECLAIM_MS: raw })).toBe(expected);
	});

	it("uses the env override for managed-process lanes", () => {
		vi.stubEnv("OMK_LANE_IDLE_RECLAIM_MS", "750");
		expect(pendingLane().idleReclaim?.idleMs).toBe(750);
	});

	it("drops only the idle watch when disabled; the rejected-settlement reclaim stays", () => {
		vi.stubEnv("OMK_LANE_IDLE_RECLAIM_MS", "0");
		const lane = pendingLane();
		expect(lane.idleReclaim).toBeUndefined();
		expect("idleReclaim" in lane).toBe(false);
		expect(typeof lane.reclaim).toBe("function");
	});
});
