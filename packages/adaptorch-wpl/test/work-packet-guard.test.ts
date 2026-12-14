import { describe, expect, it } from "vitest";
import {
	evaluateWorkPacketPreToolGuard,
	pathMatchesWorkPacketPattern,
	type WorkPacketScopePolicy,
} from "../src/work-packet-guard.ts";

describe("Work Packet pre-tool guard", () => {
	const policy: WorkPacketScopePolicy = {
		allowed_paths: ["packages/coding-agent/src/**", "packages/coding-agent/test/*.test.ts"],
		forbidden_globs: ["**/*.env*", ".git/**", "**/secrets/**"],
		max_turns: 12,
		max_wall_sec: 300,
	};

	it("matches literal prefixes, single-segment globs, and recursive globs", () => {
		expect(pathMatchesWorkPacketPattern("packages/coding-agent/src/a.ts", "packages/coding-agent/src")).toBe(true);
		expect(pathMatchesWorkPacketPattern("packages/coding-agent/src/sub/b.ts", "packages/coding-agent/src/**")).toBe(
			true,
		);
		expect(
			pathMatchesWorkPacketPattern("packages/coding-agent/test/a.test.ts", "packages/coding-agent/test/*.test.ts"),
		).toBe(true);
		expect(
			pathMatchesWorkPacketPattern(
				"packages/coding-agent/test/nested/a.test.ts",
				"packages/coding-agent/test/*.test.ts",
			),
		).toBe(false);
		expect(pathMatchesWorkPacketPattern("config/.env.local", "**/*.env*")).toBe(true);
	});

	it("allows in-scope mutations and read-only access outside allowed_paths unless forbidden", () => {
		expect(
			evaluateWorkPacketPreToolGuard(policy, {
				toolName: "edit",
				targetPaths: ["packages/coding-agent/src/core/foo.ts"],
				isMutating: true,
				turnsElapsed: 3,
				wallSecElapsed: 42,
			}).allowed,
		).toBe(true);

		expect(
			evaluateWorkPacketPreToolGuard(policy, {
				toolName: "read",
				targetPaths: ["README.md"],
				isMutating: false,
				turnsElapsed: 3,
				wallSecElapsed: 42,
			}).allowed,
		).toBe(true);
	});

	it("blocks forbidden_globs, outside allowed_paths, path traversal, and budget ceilings", () => {
		expect(
			evaluateWorkPacketPreToolGuard(policy, {
				toolName: "read",
				targetPaths: ["app/secrets/token.json"],
				isMutating: false,
				turnsElapsed: 1,
				wallSecElapsed: 10,
			}),
		).toMatchObject({ allowed: false, violation: "forbidden_glob", matchedRule: "**/secrets/**" });

		expect(
			evaluateWorkPacketPreToolGuard(policy, {
				toolName: "write",
				targetPaths: ["package.json"],
				isMutating: true,
				turnsElapsed: 1,
				wallSecElapsed: 10,
			}),
		).toMatchObject({ allowed: false, violation: "outside_allowed_paths", matchedPath: "package.json" });

		expect(
			evaluateWorkPacketPreToolGuard(policy, {
				toolName: "edit",
				targetPaths: ["../outside.ts"],
				isMutating: true,
				turnsElapsed: 1,
				wallSecElapsed: 10,
			}),
		).toMatchObject({ allowed: false, violation: "path_traversal" });

		expect(
			evaluateWorkPacketPreToolGuard(policy, {
				toolName: "bash",
				targetPaths: [],
				isMutating: true,
				turnsElapsed: 12,
				wallSecElapsed: 50,
			}),
		).toMatchObject({ allowed: false, violation: "max_turns_exceeded" });

		expect(
			evaluateWorkPacketPreToolGuard(policy, {
				toolName: "bash",
				targetPaths: [],
				isMutating: true,
				turnsElapsed: 2,
				wallSecElapsed: 300,
			}),
		).toMatchObject({ allowed: false, violation: "max_wall_sec_exceeded" });
	});
});
