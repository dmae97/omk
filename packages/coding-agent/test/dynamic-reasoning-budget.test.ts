import { describe, expect, it } from "vitest";
import { allocateDynamicReasoningBudget } from "../src/metacognition/dynamic-reasoning-budget.ts";

const LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const;

describe("P2-1: allocateDynamicReasoningBudget", () => {
	it("escalates reasoning level on low metacognitive confidence or repeated failures", () => {
		const res = allocateDynamicReasoningBudget({
			baseLevel: "medium",
			availableLevels: LEVELS,
			confidence: 0.35,
			consecutiveFailures: 2,
			remainingBudgetFraction: 0.7,
			riskLevel: "medium",
			verificationStale: false,
		});
		expect(res.level).toBe("xhigh");
		expect(res.escalationDelta).toBe(2);
		expect(res.reasons).toContain("metacog.low_confidence");
		expect(res.reasons).toContain("metacog.repeated_failures");
	});

	it("never downgrades high-risk or stale-verification turns even under tight budget", () => {
		const res = allocateDynamicReasoningBudget({
			baseLevel: "medium",
			availableLevels: LEVELS,
			confidence: 0.95,
			consecutiveFailures: 0,
			remainingBudgetFraction: 0.15,
			riskLevel: "high",
			verificationStale: true,
		});
		expect(res.level).toBe("high");
		expect(res.escalationDelta).toBeGreaterThanOrEqual(0);
		expect(res.reasons).toContain("metacog.safety_floor");
	});

	it("conserves reasoning budget on high-confidence low-risk turns when remaining budget is tight", () => {
		const res = allocateDynamicReasoningBudget({
			baseLevel: "medium",
			availableLevels: LEVELS,
			confidence: 0.92,
			consecutiveFailures: 0,
			remainingBudgetFraction: 0.25,
			riskLevel: "low",
			verificationStale: false,
		});
		expect(res.level).toBe("low");
		expect(res.escalationDelta).toBe(-1);
		expect(res.reasons).toContain("metacog.budget_conserve");
	});

	it("orders max and ultra above xhigh and never downgrades max to low under high risk + failures (N26)", () => {
		const allLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

		// High risk + repeated failures + low confidence from max escalates to ultra (+1), never downgrading to low
		const escalated = allocateDynamicReasoningBudget({
			baseLevel: "max",
			availableLevels: allLevels,
			confidence: 0.2,
			consecutiveFailures: 3,
			remainingBudgetFraction: 0.5,
			riskLevel: "high",
			verificationStale: true,
		});
		expect(escalated.level).toBe("ultra");
		expect(escalated.escalationDelta).toBe(1);

		// When max is the top available level, escalating from max stays at max (delta 0)
		const clamped = allocateDynamicReasoningBudget({
			baseLevel: "max",
			availableLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
			confidence: 0.2,
			consecutiveFailures: 3,
			remainingBudgetFraction: 0.5,
			riskLevel: "high",
			verificationStale: false,
		});
		expect(clamped.level).toBe("max");
		expect(clamped.escalationDelta).toBe(0);

		// Budget conservation steps down monotonically: ultra -> max, max -> xhigh
		const fromUltra = allocateDynamicReasoningBudget({
			baseLevel: "ultra",
			availableLevels: allLevels,
			confidence: 0.95,
			consecutiveFailures: 0,
			remainingBudgetFraction: 0.2,
			riskLevel: "low",
			verificationStale: false,
		});
		expect(fromUltra.level).toBe("max");
		expect(fromUltra.escalationDelta).toBe(-1);

		const fromMax = allocateDynamicReasoningBudget({
			baseLevel: "max",
			availableLevels: allLevels,
			confidence: 0.95,
			consecutiveFailures: 0,
			remainingBudgetFraction: 0.2,
			riskLevel: "low",
			verificationStale: false,
		});
		expect(fromMax.level).toBe("xhigh");
		expect(fromMax.escalationDelta).toBe(-1);
	});
});
