import { describe, expect, it } from "vitest";
import { isReadOnlyBashCommand } from "../src/readonly-bash-claim.ts";
import { scheduleDagLevels } from "../src/tool-dag-scheduler.ts";
import { resolveToolClaims, resolveToolClaimsForCall } from "../src/tool-resource-claims.ts";

describe("isReadOnlyBashCommand", () => {
	it("accepts workspace-scoped read-only inspection commands and simple pipes", () => {
		expect(isReadOnlyBashCommand("git status")).toBe(true);
		expect(isReadOnlyBashCommand("git --no-pager diff --stat")).toBe(true);
		expect(isReadOnlyBashCommand("git log -n 5 --oneline")).toBe(true);
		expect(isReadOnlyBashCommand("git diff main..HEAD")).toBe(true);
		expect(isReadOnlyBashCommand("git branch --show-current")).toBe(true);
		expect(isReadOnlyBashCommand("git tag -l v1*")).toBe(true);
		expect(isReadOnlyBashCommand("rg -i 'foo' src/ | sort | uniq -c | head -n 20")).toBe(true);
		expect(isReadOnlyBashCommand("wc -l package.json")).toBe(true);
		expect(isReadOnlyBashCommand("node --version")).toBe(true);
	});

	it("fails closed on mutations, redirections, chaining, expansions, and workspace escapes", () => {
		expect(isReadOnlyBashCommand("rm -rf dist")).toBe(false);
		expect(isReadOnlyBashCommand("git status > status.txt")).toBe(false);
		expect(isReadOnlyBashCommand("git status && npm test")).toBe(false);
		expect(isReadOnlyBashCommand("git status; echo done")).toBe(false);
		expect(isReadOnlyBashCommand("cat $(echo foo)")).toBe(false);
		expect(isReadOnlyBashCommand("cat $HOME/secret")).toBe(false);
		expect(isReadOnlyBashCommand("cat /etc/passwd")).toBe(false);
		expect(isReadOnlyBashCommand("cat ../secret.txt")).toBe(false);
		expect(isReadOnlyBashCommand("cat ~/.ssh/id_rsa")).toBe(false);
		expect(isReadOnlyBashCommand("git tag v1.0.0")).toBe(false);
		expect(isReadOnlyBashCommand("git branch -D old")).toBe(false);
		expect(isReadOnlyBashCommand("git -C /other status")).toBe(false);
		expect(isReadOnlyBashCommand("sort -oout.txt a.txt")).toBe(false);
		expect(isReadOnlyBashCommand("uniq in.txt out.txt")).toBe(false);
		expect(isReadOnlyBashCommand("fd . -x rm")).toBe(false);
		expect(isReadOnlyBashCommand("rg --pre sh foo src/")).toBe(false);
		expect(isReadOnlyBashCommand("env rm -rf .")).toBe(false);
		expect(isReadOnlyBashCommand("tail -f app.log")).toBe(false);
		expect(isReadOnlyBashCommand("tail -qf app.log")).toBe(false);
		expect(isReadOnlyBashCommand("sort -uo out.txt a.txt")).toBe(false);
		expect(isReadOnlyBashCommand("sort --compress-program=sh a.txt")).toBe(false);
		expect(isReadOnlyBashCommand("tree -ao out.txt")).toBe(false);
		expect(isReadOnlyBashCommand("fd -Hx rm")).toBe(false);
		expect(isReadOnlyBashCommand("python3 -v")).toBe(false);
		expect(isReadOnlyBashCommand("python3 -V")).toBe(true);
		expect(isReadOnlyBashCommand("python3 --version")).toBe(true);
		expect(isReadOnlyBashCommand("git status\nrm -rf .")).toBe(false);
		expect(isReadOnlyBashCommand("")).toBe(false);
	});
});

describe("dag-v2 read-only bash claims", () => {
	const cwd = "/repo";

	it("keeps bash exclusive by default (G0 flag-off parity)", async () => {
		const resolution = resolveToolClaims({ name: "bash", arguments: { command: "git status" } }, { cwd });
		expect(resolution).toEqual({ kind: "exclusive" });

		const plan = await scheduleDagLevels(
			[
				{ id: "1", name: "bash", arguments: { command: "git status" } },
				{ id: "2", name: "read", arguments: { path: "src/a.ts" } },
			],
			{ cwd },
		);
		expect(plan.levels).toEqual([[0], [1]]);
	});

	it("co-schedules read-only bash with reads while serializing against workspace writes", async () => {
		const plan = await scheduleDagLevels(
			[
				{ id: "1", name: "bash", arguments: { command: "git status" } },
				{ id: "2", name: "read", arguments: { path: "src/a.ts" } },
				{ id: "3", name: "bash", arguments: { command: "git diff --stat" } },
				{ id: "4", name: "edit", arguments: { path: "src/a.ts", oldText: "a", newText: "b" } },
				{ id: "5", name: "bash", arguments: { command: "npm test" } },
			],
			{ cwd, allowReadOnlyBashClaims: true },
		);
		expect(plan.levels).toEqual([[0, 1, 2], [3], [4]]);
	});

	it("respects sequential toolPolicy and resolves through resourceKeyResolver", async () => {
		const seq = await resolveToolClaimsForCall(
			{ id: "1", name: "bash", arguments: { command: "git status" } },
			{
				cwd,
				allowReadOnlyBashClaims: true,
				toolPolicies: new Map([["bash", "sequential"]]),
			},
		);
		expect(seq).toEqual({ kind: "exclusive" });

		const withResolver = await resolveToolClaimsForCall(
			{ id: "2", name: "bash", arguments: { command: "git status" } },
			{
				cwd,
				allowReadOnlyBashClaims: true,
				resourceKeyResolver: {
					resolvePath: async (raw) => ({ lexicalKey: raw, realKey: "/real/repo", inodeKey: "dev:1" }),
				},
			},
		);
		expect(withResolver).toEqual({
			kind: "claims",
			claims: [{ kind: "path", key: "/repo", realKey: "/real/repo", inodeKey: "dev:1", access: "read" }],
		});
	});
});
