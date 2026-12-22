import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SubagentManager } from "../src/core/subagents/manager.ts";
import { cleanupSubagentWorkspace, prepareSubagentWorkspace } from "../src/core/subagents/workspace-isolation.ts";

describe("subagent workspace cleanup", () => {
	let base: string;
	let repo: string;
	const git = (args: string[], cwd = repo) =>
		execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], {
			cwd,
			encoding: "utf8",
		}).trim();

	beforeEach(() => {
		base = mkdtempSync(join(tmpdir(), "omk-ws-cleanup-"));
		repo = join(base, "repo");
		mkdirSync(repo);
		git(["init", "-q"]);
		writeFileSync(join(repo, "a"), "1");
		git(["add", "a"]);
		git(["commit", "-qm", "base"]);
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));

	for (const mode of ["share", "branch"] as const) {
		it(`${mode}: removes an untouched worktree`, async () => {
			const ws = await prepareSubagentWorkspace(mode, repo, "w", undefined, base);
			expect(await cleanupSubagentWorkspace(ws)).toBe(true);
			expect(existsSync(ws.cwd)).toBe(false);
			expect(git(["branch", "--list", "omk-subagent/*"])).toBe("");
		});

		it(`${mode}: keeps uncommitted files`, async () => {
			const ws = await prepareSubagentWorkspace(mode, repo, "w", undefined, base);
			writeFileSync(join(ws.cwd, "wip"), "x");
			expect(await cleanupSubagentWorkspace(ws)).toBe(false);
			expect(existsSync(join(ws.cwd, "wip"))).toBe(true);
		});

		it(`${mode}: keeps commits no other ref holds, then removes them once merged`, async () => {
			const ws = await prepareSubagentWorkspace(mode, repo, "w", undefined, base);
			writeFileSync(join(ws.cwd, "done"), "x");
			git(["add", "done"], ws.cwd);
			git(["commit", "-qm", "result"], ws.cwd);
			expect(await cleanupSubagentWorkspace(ws)).toBe(false);
			const result = git(["rev-parse", "HEAD"], ws.cwd);
			git(["merge", "-q", "--ff-only", result]);
			expect(await cleanupSubagentWorkspace(ws)).toBe(true);
			expect(existsSync(ws.cwd)).toBe(false);
		});
	}

	it("kill reports the worktree it kept", async () => {
		const manager = new SubagentManager({
			cwd: repo,
			runner: {
				runTurn: async () => ({ text: "ok" }),
			} as never,
		});
		const started = await manager.invoke({ typeName: "self", role: "w", prompt: "p", workspace: "branch" });
		await manager.waitForIdle(started.id);
		writeFileSync(join(started.cwd, "wip"), "x");
		await manager.kill([started.id]);
		expect(manager.get(started.id)?.keptWorkspace).toBe(started.cwd);
		expect(existsSync(join(started.cwd, "wip"))).toBe(true);
		rmSync(started.cwd, { recursive: true, force: true });
	});
});
