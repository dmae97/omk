import { describe, expect, it } from "vitest";
import { DurableGoalError } from "../src/core/durable-goal.ts";
import { parseGoalBudget } from "../src/core/extensions/builtin/goal-budget-command.ts";

describe("parseGoalBudget", () => {
	it.each(["clear", "  clear  "])("returns null for %j", (input) => {
		expect(parseGoalBudget(input)).toBeNull();
	});

	it("parses valid cost, deadline, and combined budgets", () => {
		expect(parseGoalBudget("5")).toEqual({ maxCostUsd: 5 });
		expect(parseGoalBudget("$2.5")).toEqual({ maxCostUsd: 2.5 });
		expect(parseGoalBudget("5 -")).toEqual({ maxCostUsd: 5 });
		expect(parseGoalBudget("1 2099-01-01T00:00:00Z")).toEqual({
			maxCostUsd: 1,
			deadlineIso: "2099-01-01T00:00:00.000Z",
		});
		const deadlineOnly = parseGoalBudget("- 2099-01-01");
		expect(deadlineOnly).toEqual({ deadlineIso: "2099-01-01T00:00:00.000Z" });
		expect("maxCostUsd" in deadlineOnly!).toBe(false);
	});

	it.each(["", "-", "- -", "0", "-3", "abc", "$", "Infinity", "1 2 3", "clear now", "1 not-a-date"])(
		"throws DurableGoalError(invalid-input) for %j",
		(input) => {
			expect(() => parseGoalBudget(input)).toThrowError(DurableGoalError);
			try {
				parseGoalBudget(input);
			} catch (err) {
				expect(err).toBeInstanceOf(DurableGoalError);
				expect((err as DurableGoalError).code).toBe("invalid-input");
			}
		},
	);
});
