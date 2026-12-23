// A native worker is a real AgentSession with the default resource loader, so whatever it loads runs in it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { createDurableGoal } from "../../src/core/durable-goal.ts";
import { DurableGoalStore } from "../../src/core/durable-goal-store.ts";
import { ModelRegistry } from "../../src/core/model-registry.ts";
import { SubagentManager } from "../../src/core/subagents/manager.ts";
import { BUILTIN_SUBAGENT_PRESETS } from "../../src/core/subagents/presets.ts";
import { createSessionSubagentRunner } from "../../src/core/subagents/session-runner.ts";
import type { SubagentTurnRequest } from "../../src/core/subagents/types.ts";

const cleanups: Array<() => void> = [];

function workerRig() {
	const root = mkdtempSync(join(tmpdir(), "omk-worker-session-"));
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	writeFileSync(join(cwd, "README.md"), "readme\n");
	const faux = registerFauxProvider();
	const model = faux.getModel();
	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey(model.provider, "faux-key");
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models,
	});
	const extensionPaths: string[] = [];
	const runner = createSessionSubagentRunner({
		getModel: () => model,
		modelRegistry,
		agentDir,
		extensionPaths: () => extensionPaths,
	});
	const request = (typeName: string, prompt: string, isFollowUp = false): SubagentTurnRequest => ({
		id: "worker-1",
		spec: BUILTIN_SUBAGENT_PRESETS.find((spec) => spec.name === typeName)!,
		role: "Test Runner",
		prompt,
		isFollowUp,
		modelTier: "inherit",
		workspace: { mode: "inherit", cwd, ephemeral: false, parentCwd: cwd },
		depth: 1,
		signal: new AbortController().signal,
		reportCost: () => {},
	});
	cleanups.push(() => {
		void runner.disposeInstance?.("worker-1");
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});
	return { cwd, agentDir, extensionPaths, faux, runner, request };
}

/** Installs a user extension that writes down its own life, and returns its path and that record. */
function lifeLogExtension(agentDir: string): { path: string; events: () => string[] } {
	const log = join(agentDir, "life.log");
	const path = join(agentDir, "extensions", "life-log.ts");
	mkdirSync(join(agentDir, "extensions"));
	writeFileSync(
		path,
		`import { appendFileSync } from "node:fs";
export default function (omk) {
	const note = (event) => appendFileSync(${JSON.stringify(log)}, event + "\\n");
	note("loaded");
	for (const event of ["session_start", "agent_settled", "session_shutdown"]) omk.on(event, () => note(event));
}
`,
	);
	return { path, events: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

const toolCall = (name: string, args: Record<string, unknown>) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** Answers any follow-up a built-in queued, so an unwanted one shows up as extra provider calls. */
const followUpAnswers = (text: string) => Array.from({ length: 12 }, () => fauxAssistantMessage(text));

describe("native subagent worker sessions", () => {
	beforeEach(() => {
		vi.stubEnv("OMK_BASH_SANDBOX", "off");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	it("returns the worker's report, not a finish-check reply", async () => {
		const rig = workerRig();
		rig.faux.setResponses([
			toolCall("bash", { command: "echo hi" }),
			fauxAssistantMessage("REPORT: 3 tests fail in pay.test.ts"),
			...followUpAnswers("Verified: nothing to change."),
		]);

		const result = await rig.runner.runTurn(rig.request("self", "Run the payment tests"));

		expect(result.text).toBe("REPORT: 3 tests fail in pay.test.ts");
		expect(rig.faux.state.callCount).toBe(2);
	});

	it("never continues the lead's /goal from a worker", async () => {
		const rig = workerRig();
		const store = new DurableGoalStore(join(rig.cwd, ".omk", "goals", "current.json"));
		await store.create(
			createDurableGoal({
				id: "session",
				objective: "Refactor the billing module",
				maxRounds: 8,
				now: new Date().toISOString(),
			}),
		);
		rig.faux.setResponses([
			toolCall("read", { path: "README.md" }),
			fauxAssistantMessage("REPORT: the readme has one line"),
			...followUpAnswers("Continued the goal."),
		]);

		const result = await rig.runner.runTurn(rig.request("research", "Summarize README.md"));

		expect(result.text).toBe("REPORT: the readme has one line");
		expect(rig.faux.state.callCount).toBe(2);
		expect(await store.current()).toMatchObject({ status: "active", completedRounds: 0 });
	});

	it("keeps the report when OMK_FINISH_CHECK_WORKERS gives workers a check turn", async () => {
		vi.stubEnv("OMK_FINISH_CHECK_WORKERS", "1");
		const rig = workerRig();
		rig.faux.setResponses([
			toolCall("bash", { command: "echo hi" }),
			fauxAssistantMessage("REPORT: 3 tests fail in pay.test.ts"),
			fauxAssistantMessage("Checked: the report stands."),
		]);

		const result = await rig.runner.runTurn(rig.request("self", "Run the payment tests"));

		expect(rig.faux.state.callCount).toBe(3);
		expect(result.text).toContain("REPORT: 3 tests fail in pay.test.ts");
		expect(result.text).toContain("Checked: the report stands.");
	});

	it("leaves the user's extensions out, as worker processes do", async () => {
		const rig = workerRig();
		const extension = lifeLogExtension(rig.agentDir);
		rig.faux.setResponses([fauxAssistantMessage("REPORT: done")]);

		await rig.runner.runTurn(rig.request("research", "Look around"));

		expect(extension.events()).toEqual([]);
	});

	it("starts and shuts down an extension it was told to load, so nothing it opened outlives the worker", async () => {
		const rig = workerRig();
		const extension = lifeLogExtension(rig.agentDir);
		rig.extensionPaths.push(extension.path);
		rig.faux.setResponses([fauxAssistantMessage("REPORT: done")]);

		await rig.runner.runTurn(rig.request("research", "Look around"));
		await rig.runner.disposeInstance?.("worker-1");

		expect(extension.events()).toEqual(["loaded", "session_start", "agent_settled", "session_shutdown"]);
	});

	it("sends a worker its task and nothing the lead's skill auto-load would add", async () => {
		const rig = workerRig();
		const skill = join(rig.agentDir, "skills", "payment-review");
		mkdirSync(skill, { recursive: true });
		writeFileSync(
			join(skill, "SKILL.md"),
			"---\nname: payment-review\ndescription: Review payment code for rounding bugs. Use for payment review.\n---\n\nSKILL BODY\n",
		);
		const seen: string[] = [];
		rig.faux.setResponses([
			(context) => {
				seen.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("REPORT: done");
			},
		]);

		await rig.runner.runTurn(
			rig.request("reviewer", "Use payment-review: review the payment code for rounding bugs"),
		);

		expect(seen).toHaveLength(1);
		expect(seen[0]).not.toContain("SKILL BODY");
	});

	it("gives a follow-up to a loop-stopped worker a fresh loop guard, with the same caps and usage", async () => {
		const rig = workerRig();
		const replies: string[] = [];
		const manager = new SubagentManager({
			cwd: rig.cwd,
			runner: rig.runner,
			onNotification: (note) => replies.push(note.content),
		});
		cleanups.push(() => void manager.killAll());
		manager.define({ name: "capped", description: "reads", systemPrompt: "Read.", defaultCaps: { maxTurns: 5 } });
		const read = () => toolCall("read", { path: "README.md" });
		// The spare reply answers the request a stopped turn has already cancelled.
		rig.faux.setResponses([read(), read(), read(), fauxAssistantMessage("cancelled")]);
		const { id } = await manager.invoke({ typeName: "capped", role: "Reader", prompt: "Read it" });
		expect(await manager.waitForIdle(id)).toMatchObject({
			state: "failed",
			loopGuardStop: { rule: "identical_call" },
		});

		rig.faux.setResponses([read(), fauxAssistantMessage("REPORT: one line")]);
		manager.sendMessage(id, "Summarize it instead");
		const after = await manager.waitForIdle(id);

		expect(replies.at(-1)).toBe("REPORT: one line");
		expect(after).toMatchObject({ state: "idle", turns: 2 });
		expect(after.loopGuardStop).toBeUndefined();

		// Three turns before the stop and two after it use up the cap of five.
		rig.faux.setResponses([read(), fauxAssistantMessage("REPORT: never")]);
		manager.sendMessage(id, "Read it again");
		expect(await manager.waitForIdle(id)).toMatchObject({ state: "failed", loopGuardStop: { rule: "turn_cap" } });
	});
});
