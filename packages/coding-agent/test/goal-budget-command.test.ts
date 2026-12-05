import { describe, expect, it } from "vitest";
import { DurableGoalError } from "../src/core/durable-goal.ts";
import { parseGoalBudget } from "../src/core/extensions/builtin/goal-budget-command.ts";

describe("parseGoalBudget", () => {
	it.each(["clear", "  clear  "])("returns null for %j", (input) => {
		expect(parseGoalBudget(input)).toBeNull();
	});

	it.each([
		["5", { maxCostUsd: 5 }],
		["$2.5", { maxCostUsd: 2.5 }],
		["5 -", { maxCostUsd: 5 }],
		["1 2099-01-01T00:00:00Z", { maxCostUsd: 1, deadlineIso: "2099-01-01T00:00:00.000Z" }],
		["- 2099-01-01", { deadlineIso: "2099-01-01T00:00:00.000Z" }],
	])("parses %j into %j", (input, expected) => {
		const parsed = parseGoalBudget(input);
		expect(parsed).toStrictEqual(expected);
	});

	it("omits maxCostUsd when only a deadline is provided", () => {
		const parsed = parseGoalBudget("- 2099-01-01");
		expect(parsed).toStrictEqual({ deadlineIso: "2099-01-01T00:00:00.000Z" });
		expect(parsed).not.toHaveProperty("maxCostUsd");
	});

	it.each(["", "-", "- -", "0", "-3", "abc", "$", "Infinity", "1 2 3", "clear now", "1 not-a-date"])(
		"rejects %j with invalid-input DurableGoalError",
		(input) => {
			let caught: unknown;
			try {
				parseGoalBudget(input);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(DurableGoalError);
			expect((caught as DurableGoalError).code).toBe("invalid-input");
		},
	);
});
