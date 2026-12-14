import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Context, Model } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DurableGoalStore } from "../src/core/durable-goal-store.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import goalController, { type GoalControllerOptions } from "../src/core/extensions/builtin/goal-controller.ts";
import { GOAL_SETTLED_OUTCOME_EVENT } from "../src/core/extensions/builtin/goal-controller-text.ts";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "../src/core/extensions/types.ts";
import type { CompleteCriticFn } from "../src/core/goal-verify/independent-critic.ts";

const FAKE_MODEL: Model<string> = {
	id: "critic-test-model",
	name: "Critic Test Model",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://example.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

function makeAssistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "openai",
		model: FAKE_MODEL.id,
		usage: {
			input: 100,
			output: 40,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 140,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const roots: string[] = [];

function gitRepo(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "omk-goal-critic-")));
	roots.push(root);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
	git("init", "-q");
	git("config", "user.email", "critic@test.invalid");
	git("config", "user.name", "critic");
	git("config", "commit.gpgsign", "false");
	writeFileSync(join(root, "app.txt"), "v1\n");
	git("add", ".");
	git("commit", "-qm", "init");
	return root;
}

function goalStore(cwd: string): DurableGoalStore {
	return new DurableGoalStore(join(cwd, ".omk", "goals", "current.json"));
}

function createHarness(cwd: string, options: GoalControllerOptions & { model?: Model<string> } = {}) {
	const commands = new Map<string, RegisteredCommand>();
	const handlers = new Map<string, (event: never, context: never) => unknown>();
	const notifications: Array<{ readonly message: string; readonly level: string }> = [];
	const entries: Array<{ readonly type: string; readonly data: unknown }> = [];
	const messages: string[] = [];
	const outcomes: Array<{ readonly outcome: string }> = [];
	const events = createEventBus();
	events.on(GOAL_SETTLED_OUTCOME_EVENT, (payload) => {
		outcomes.push(payload as { readonly outcome: string });
	});
	const omk = {
		registerCommand: (name: string, command: RegisteredCommand) => commands.set(name, command),
		on: (event: string, handler: (event: never, context: never) => unknown) => handlers.set(event, handler),
		appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
		sendUserMessage: (message: string) => messages.push(message),
		events,
	} as unknown as ExtensionAPI;

	goalController(omk, options);

	const ctx = {
		cwd,
		model: "model" in options ? options.model : FAKE_MODEL,
		signal: undefined,
		hasUI: false,
		ui: {
			notify: (message: string, level: string) => notifications.push({ message, level }),
			confirm: async () => false,
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
	} as unknown as ExtensionCommandContext;

	return {
		goal: async (args: string) => {
			const cmd = commands.get("goal");
			if (!cmd) throw new Error("goal command missing");
			await cmd.handler(args, ctx);
		},
		settle: async () => {
			const handler = handlers.get("agent_settled");
			if (!handler) throw new Error("agent_settled handler missing");
			await handler({ type: "agent_settled", messages: [] } as never, ctx as never);
		},
		notifications,
		entries,
		messages,
		outcomes,
	};
}

beforeEach(() => {
	vi.stubEnv("OMK_BASH_SANDBOX", "off");
	vi.stubEnv("OMK_EVIDENCE_LIFECYCLE", "0");
	vi.stubEnv("OMK_GOAL_AUTONOMY", "0");
});

afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("goal-controller independent critic gate", () => {
	it("stays completely idle when OMK_GOAL_CRITIC is unset (G0 default parity)", async () => {
		const cwd = gitRepo();
		const criticSpy = vi.fn<CompleteCriticFn>();
		const h = createHarness(cwd, { completeCritic: criticSpy });

		await h.goal("Ship v2");
		await h.goal("verify grep -q v2 app.txt");
		writeFileSync(join(cwd, "app.txt"), "v2\n");
		await h.settle();

		expect(criticSpy).not.toHaveBeenCalled();
		expect((await goalStore(cwd).current())?.status).toBe("completed");
		expect(h.entries.some((e) => e.type === "goal_critic_verdict")).toBe(false);
		expect(h.outcomes).toEqual([{ outcome: "completed" }]);
	});

	it("audits passing /goal verify in fresh context and completes on pass verdict", async () => {
		vi.stubEnv("OMK_GOAL_CRITIC", "1");
		const cwd = gitRepo();
		const seenContexts: Context[] = [];
		const completeCritic: CompleteCriticFn = async (_model, context) => {
			seenContexts.push(context);
			return makeAssistantMessage([
				{
					type: "text",
					text: JSON.stringify({
						schema: "omk-judge-verdict-1",
						status: "pass",
						summary: "Diff updates app.txt to v2 and receipt passed.",
						findings: [],
					}),
				},
			]);
		};
		const h = createHarness(cwd, { completeCritic });

		await h.goal("Ship v2");
		await h.goal("verify grep -q v2 app.txt");
		writeFileSync(join(cwd, "app.txt"), "v2\n");
		await h.settle();

		expect(seenContexts).toHaveLength(1);
		expect(seenContexts[0]?.messages).toHaveLength(1);
		expect((await goalStore(cwd).current())?.status).toBe("completed");
		expect(h.entries.some((e) => e.type === "goal_critic_verdict")).toBe(true);
		expect(h.outcomes).toEqual([{ outcome: "completed" }]);
	});

	it("rejects round 1 with follow-up repair, carries priorFindings into round 2, then completes on pass", async () => {
		vi.stubEnv("OMK_GOAL_CRITIC", "1");
		const cwd = gitRepo();
		const seenPrompts: string[] = [];
		let callCount = 0;
		const completeCritic: CompleteCriticFn = async (_model, context) => {
			callCount += 1;
			const firstMsg = context.messages[0];
			const promptText =
				firstMsg && firstMsg.role === "user" && Array.isArray(firstMsg.content)
					? firstMsg.content
							.filter((b): b is { type: "text"; text: string } => b.type === "text")
							.map((b) => b.text)
							.join("\n")
					: "";
			seenPrompts.push(promptText);
			if (callCount === 1) {
				return makeAssistantMessage([
					{
						type: "text",
						text: JSON.stringify({
							schema: "omk-judge-verdict-1",
							status: "fail",
							summary: "Missing release note marker in app.txt",
							findings: [
								{
									severity: "major",
									file: "app.txt",
									summary: "Add release marker",
									evidence: "app.txt only contains v2",
								},
							],
						}),
					},
				]);
			}
			return makeAssistantMessage([
				{
					type: "text",
					text: JSON.stringify({
						schema: "omk-judge-verdict-1",
						status: "pass",
						summary: "Prior finding resolved.",
						findings: [],
					}),
				},
			]);
		};
		const h = createHarness(cwd, { completeCritic });

		await h.goal("Ship v2 with release marker");
		await h.goal("verify grep -q v2 app.txt");
		writeFileSync(join(cwd, "app.txt"), "v2\n");
		await h.settle();

		const afterRound1 = await goalStore(cwd).current();
		expect(afterRound1?.status).toBe("active");
		expect(afterRound1?.completedRounds).toBe(1);
		expect(h.messages).toHaveLength(1);
		expect(h.messages[0]).toContain("Add release marker");
		expect(h.outcomes).toEqual([]);

		writeFileSync(join(cwd, "app.txt"), "v2 release-ready\n");
		await h.settle();

		expect(seenPrompts).toHaveLength(2);
		expect(seenPrompts[1]).toContain("Prior round findings to verify resolved:");
		expect(seenPrompts[1]).toContain("Add release marker");
		expect((await goalStore(cwd).current())?.status).toBe("completed");
		expect(h.outcomes).toEqual([{ outcome: "completed" }]);
	});

	it("fails closed and blocks the goal when critic stays incomplete/fail through round 2", async () => {
		vi.stubEnv("OMK_GOAL_CRITIC", "1");
		const cwd = gitRepo();
		const completeCritic: CompleteCriticFn = async () =>
			makeAssistantMessage([{ type: "text", text: "not valid json" }]);
		const h = createHarness(cwd, { completeCritic });

		await h.goal("Ship v2");
		await h.goal("verify grep -q v2 app.txt");
		writeFileSync(join(cwd, "app.txt"), "v2\n");

		await h.settle();
		expect((await goalStore(cwd).current())?.status).toBe("active");

		await h.settle();
		expect((await goalStore(cwd).current())?.status).toBe("blocked");
		expect(h.outcomes).toEqual([{ outcome: "blocked" }]);
	});

	it("fails closed without completing when no active model is configured", async () => {
		vi.stubEnv("OMK_GOAL_CRITIC", "1");
		const cwd = gitRepo();
		const h = createHarness(cwd, { model: undefined });

		await h.goal("Ship v2");
		await h.goal("verify grep -q v2 app.txt");
		writeFileSync(join(cwd, "app.txt"), "v2\n");
		await h.settle();

		expect((await goalStore(cwd).current())?.status).toBe("active");
		expect(h.notifications.some((n) => n.level === "error" && n.message.includes("no active model"))).toBe(true);
	});
});
