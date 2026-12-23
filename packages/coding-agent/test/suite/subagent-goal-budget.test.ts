// A /goal cost budget with native workers, through the real extensions and the production session runner.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
	unregisterApiProviders,
} from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { DurableGoalStore } from "../../src/core/durable-goal-store.ts";
import { ModelRegistry } from "../../src/core/model-registry.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import "../../src/core/subagents/session-runner.ts";

const cleanups: Array<() => void> = [];

/** The faux provider always reports cost 0; give every call a price, as real providers do. */
function priceCalls(api: string, price: (message: AssistantMessage) => AssistantMessage): void {
	const base = getApiProvider(api)!;
	const priced =
		(inner: typeof base.streamSimple): typeof base.streamSimple =>
		(model, context, options) => {
			const source = inner(model, context, options);
			const stream = createAssistantMessageEventStream();
			void (async () => {
				for await (const event of source) {
					if (event.type === "done") stream.push({ ...event, message: price(event.message) });
					else if (event.type === "error") stream.push({ ...event, error: price(event.error) });
					else stream.push(event);
				}
				stream.end();
			})();
			return stream;
		};
	registerApiProvider({ api, stream: priced(base.stream), streamSimple: priced(base.streamSimple) }, api);
	cleanups.push(() => unregisterApiProviders(api));
}

const costing = (message: AssistantMessage, total: number): AssistantMessage => ({
	...message,
	usage: { ...message.usage, cost: { ...message.usage.cost, total } },
});

const text = (content: unknown): string =>
	typeof content === "string"
		? content
		: (content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("");

const isWorker = (context: Parameters<FauxResponseFactory>[0]): boolean =>
	context.messages.some((message) => message.role === "user" && text(message.content).startsWith("[Subagent Role:"));

const toolCall = (name: string, args: Record<string, unknown>) =>
	fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

/** Lead calls cost $0.001 and worker calls $1, unless `price` says otherwise. */
async function leadRig(price?: (message: AssistantMessage, worker: boolean) => AssistantMessage) {
	const root = mkdtempSync(join(tmpdir(), "omk-goal-workers-"));
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	writeFileSync(join(cwd, "README.md"), "readme\n");
	vi.stubEnv("OMK_CODING_AGENT_DIR", agentDir);
	const faux = registerFauxProvider();
	const model = faux.getModel();
	const isWorkerReply = (message: AssistantMessage) => message.responseId === "worker";
	priceCalls(faux.api, (message) =>
		price ? price(message, isWorkerReply(message)) : costing(message, isWorkerReply(message) ? 1 : 0.001),
	);
	const authStorage = AuthStorage.inMemory();
	authStorage.setRuntimeApiKey(model.provider, "faux-key");
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: faux.api,
		models: faux.models,
	});
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model,
		authStorage,
		modelRegistry,
		sessionManager: SessionManager.inMemory(cwd),
		settingsManager: SettingsManager.inMemory(),
	});
	cleanups.push(() => {
		session.dispose();
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});
	/** Script both sessions from one queue, marking the replies that answer a worker's request. */
	const script = (lead: FauxResponseFactory, worker: FauxResponseFactory): void => {
		faux.setResponses(
			Array.from(
				{ length: 40 },
				(): FauxResponseFactory => async (context, options, state, requestModel) => {
					if (!isWorker(context)) return lead(context, options, state, requestModel);
					const reply = await worker(context, options, state, requestModel);
					return { ...reply, responseId: "worker" };
				},
			),
		);
	};
	const goal = () => new DurableGoalStore(join(cwd, ".omk", "goals", "current.json")).current();
	const stopReasons = () =>
		session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === "goal_autonomy_stop"
					? [(entry.data as { reason: string }).reason]
					: [],
			);
	return { session, script, goal, stopReasons };
}

describe("/goal budget with native subagents", () => {
	beforeEach(() => {
		vi.stubEnv("OMK_NATIVE_SUBAGENTS", "1");
		vi.stubEnv("OMK_BASH_SANDBOX", "off");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	it("stops the goal once a worker's spend passes the budget", async () => {
		const rig = await leadRig();
		await rig.session.prompt("/goal Summarize the docs");
		await rig.session.prompt("/goal budget 0.5");
		let invoked = false;
		rig.script(
			() => {
				if (invoked) return fauxAssistantMessage("waiting for the report");
				invoked = true;
				return toolCall("invoke_subagent", { typeName: "research", role: "Doc Reader", prompt: "Read it" });
			},
			() => fauxAssistantMessage("REPORT: one line"),
		);

		await rig.session.prompt("delegate");

		await vi.waitFor(async () => expect((await rig.goal())?.status).toBe("blocked"), { timeout: 10_000 });
		expect(rig.stopReasons()).toEqual(["budget-limit"]);
	});

	it("counts a killed worker, and its cut-off call as unknown rather than free", async () => {
		// The second worker call never gets usage, as when a provider only sends it with the final chunk.
		const rig = await leadRig((message, worker) => {
			if (message.stopReason !== "aborted") return costing(message, worker ? 1 : 0.001);
			return {
				...message,
				usage: { ...message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
			};
		});
		await rig.session.prompt("/goal Summarize the docs");
		await rig.session.prompt("/goal budget 100");
		let secondCallStarted = () => {};
		const inFlight = new Promise<void>((resolve) => {
			secondCallStarted = resolve;
		});
		let step = 0;
		let workerStep = 0;
		rig.script(
			async () => {
				step += 1;
				if (step === 1)
					return toolCall("invoke_subagent", { typeName: "research", role: "Doc Reader", prompt: "Read it" });
				if (step === 2) {
					await inFlight;
					return toolCall("manage_subagents", { action: "kill_all" });
				}
				return fauxAssistantMessage("worker stopped");
			},
			async (_context, options) => {
				workerStep += 1;
				if (workerStep === 1) return toolCall("read", { path: "README.md" });
				secondCallStarted();
				await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
				return fauxAssistantMessage("never seen");
			},
		);

		await rig.session.prompt("delegate");

		await vi.waitFor(async () => expect((await rig.goal())?.status).toBe("blocked"), { timeout: 10_000 });
		expect(rig.stopReasons()).toEqual(["budget-limit"]);
		const workerTurns = rig.session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === "subagent_turn_cost" ? [entry.data] : [],
			);
		expect(workerTurns).toEqual([expect.objectContaining({ costUsd: null })]);
	});

	it("leaves a budget that covers the workers alone", async () => {
		const rig = await leadRig();
		await rig.session.prompt("/goal Summarize the docs");
		await rig.session.prompt("/goal budget 100");
		let invoked = false;
		rig.script(
			() => {
				if (invoked) return fauxAssistantMessage("waiting for the report");
				invoked = true;
				return toolCall("invoke_subagent", { typeName: "research", role: "Doc Reader", prompt: "Read it" });
			},
			() => fauxAssistantMessage("REPORT: one line"),
		);

		await rig.session.prompt("delegate");
		await vi.waitFor(
			() => {
				const delivered = rig.session.messages.some(
					(message) => message.role === "custom" && message.customType === "subagent_message",
				);
				expect(delivered && !rig.session.isStreaming && rig.session.pendingMessageCount === 0).toBe(true);
			},
			{ timeout: 10_000 },
		);
		await rig.session.agent.waitForIdle();
		await rig.session.prompt("/goal");

		expect((await rig.goal())?.status).toBe("active");
		expect(rig.stopReasons()).toEqual([]);
		const workerTurns = rig.session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === "subagent_turn_cost" ? [entry.data] : [],
			);
		expect(workerTurns).toEqual([expect.objectContaining({ costUsd: 1 })]);
	});
});
