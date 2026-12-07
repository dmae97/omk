import { describe, expect, it } from "vitest";
import { inferSubagentLaneRole } from "./lane-role.ts";

describe("inferSubagentLaneRole", () => {
	const agents = [
		{ name: "scout", tools: ["read", "grep", "find", "ls"] },
		{ name: "reviewer", tools: ["read", "grep"] },
		{ name: "security-auditor", tools: ["read", "grep"] },
		{ name: "worker", tools: ["read", "edit", "write", "bash"] },
	];

	it("maps read-only agents to non-writing orchestration roles for parallel batching", () => {
		expect(inferSubagentLaneRole("scout", agents)).toBe("planner");
		expect(inferSubagentLaneRole("reviewer", agents)).toBe("critic");
		expect(inferSubagentLaneRole("security-auditor", agents)).toBe("security");
	});

	it("keeps write-capable agents or explicit writeScope lanes as executor", () => {
		expect(inferSubagentLaneRole("worker", agents)).toBe("executor");
		expect(inferSubagentLaneRole("scout", agents, ["src/a.ts"])).toBe("executor");
	});
});
