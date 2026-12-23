import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
	type Api,
	type AssistantMessage,
	type Context,
	getModel,
	type Message,
	type Model,
	type SimpleStreamOptions,
} from "omk-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSdkProviderStream } from "../src/core/sdk-provider-stream.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	PrefixCheckingAnthropicServer,
	type PrefixCheckingServerOptions,
	thinkingIn,
} from "./helpers/prefix-checking-anthropic-server.ts";

const TOOLS: Context["tools"] = [
	{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } as never },
];

const servers: { close(): Promise<void> }[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

function openStream() {
	return createSdkProviderStream({
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }) } as never,
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
	});
}

/** A conversation that talks to the prefix-checking server and lets a test rewrite its history. */
async function converse(options: PrefixCheckingServerOptions) {
	const server = await PrefixCheckingAnthropicServer.start(options);
	servers.push(server);
	const model: Model<Api> = { ...getModel("anthropic", "claude-opus-5-6"), baseUrl: server.baseUrl };
	const stream = openStream();
	const messages: Message[] = [];
	const say = async (text: string, streamOptions: SimpleStreamOptions = {}): Promise<AssistantMessage> => {
		messages.push({ role: "user", content: text, timestamp: 0 });
		const events = await stream(
			model,
			{ systemPrompt: "s", tools: TOOLS, messages: [...messages] },
			{ reasoning: "high", ...streamOptions },
		);
		const reply = await events.result();
		if (reply.stopReason !== "error") messages.push(reply);
		return reply;
	};
	return { server, messages, say };
}

function rewriteUserText(messages: Message[], from: string, to: string): void {
	const at = messages.findIndex((message) => message.role === "user" && message.content === from);
	messages[at] = { role: "user", content: to, timestamp: 0 };
}

describe("thinking that no longer matches its conversation", () => {
	it("keeps the thinking from before the change and what follows it", async () => {
		const { server, messages, say } = await converse({
			replies: ["t1", "t2", "t3", "t4", "t5", "t6"].map((thinking) => ({ thinking, text: `after ${thinking}` })),
		});
		await say("one");
		await say("two");
		await say("three");
		rewriteUserText(messages, "two", "two, shortened");

		const recovered = await say("four");
		await say("five");
		await say("six");

		expect(server.rejections).toEqual(["messages.3.content.0"]);
		expect(server.served.slice(3).map(thinkingIn)).toEqual([["t1"], ["t1", "t4"], ["t1", "t4", "t5"]]);
		expect(recovered.diagnostics).toEqual([
			{
				type: "stale_thinking_dropped",
				timestamp: expect.any(Number),
				error: { message: expect.stringContaining("messages.3.content.0") },
				details: { blocks: 2 },
			},
		]);
	});

	it("drops all thinking when a gateway hides which block failed", async () => {
		const { server, messages, say } = await converse({
			replies: ["t1", "t2", "t3"].map((thinking) => ({ thinking, text: `after ${thinking}` })),
			describeRejection: () => "upstream refused: The block is bound to a different conversation.",
		});
		await say("one");
		await say("two");
		rewriteUserText(messages, "two", "changed");

		expect((await say("three")).stopReason).toBe("stop");
		expect(thinkingIn(server.served.at(-1)!)).toEqual([]);
	});

	it("drops the rest when the named position turns out to be too late", async () => {
		const { server, messages, say } = await converse({
			replies: ["t1", "t2", "t3"].map((thinking) => ({ thinking, text: `after ${thinking}` })),
			describeRejection: (message) => message.replace(/^messages\.\d+/, "messages.3"),
		});
		await say("one");
		await say("two");
		rewriteUserText(messages, "one", "changed");

		expect((await say("three")).stopReason).toBe("stop");
		expect(server.rejections).toHaveLength(2);
		expect(thinkingIn(server.served.at(-1)!)).toEqual([]);
	});

	it("omits an assistant message that held nothing but refused thinking", async () => {
		const { server, messages, say } = await converse({
			replies: [{ thinking: "t1" }, { thinking: "t2", text: "two" }],
		});
		await say("one");
		rewriteUserText(messages, "one", "changed");

		expect((await say("two")).stopReason).toBe("stop");
		expect(server.served.at(-1)?.messages.map((message) => message.role)).toEqual(["user", "user"]);
	});

	it("leaves the payload hook of the caller in charge of everything else", async () => {
		const seen: unknown[] = [];
		const { server, messages, say } = await converse({
			replies: ["t1", "t2"].map((thinking) => ({ thinking, text: `after ${thinking}` })),
		});
		await say("one");
		rewriteUserText(messages, "one", "changed");
		await say("two", {
			onPayload: (payload) => {
				seen.push(payload);
				return { ...(payload as object), metadata: { user_id: "from-the-hook" } };
			},
		});

		expect(seen).toHaveLength(2);
		expect(server.served.at(-1)).toMatchObject({ metadata: { user_id: "from-the-hook" } });
	});

	it("recovers on Bedrock, which spells the block differently", async () => {
		for (const name of ["NO_PROXY", "no_proxy"]) vi.stubEnv(name, "*");
		vi.stubEnv("AWS_BEDROCK_FORCE_HTTP1", "1");
		vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "1");
		vi.stubEnv("AWS_REGION", "us-east-1");
		vi.stubEnv("AWS_PROFILE", "");
		const bodies: string[] = [];
		const server = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			bodies.push(Buffer.concat(chunks).toString("utf8"));
			response.writeHead(400, { "content-type": "application/json", "x-amzn-errortype": "ValidationException" });
			response.end(
				JSON.stringify({
					message: bodies.at(-1)?.includes("reasoningContent")
						? "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation."
						: "no thinking left",
				}),
			);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		servers.push({ close: () => new Promise((resolve) => server.close(() => resolve())) });
		const model: Model<Api> = {
			...getModel("amazon-bedrock", "us.anthropic.claude-opus-5-5"),
			baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		};
		const thought: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "t1", thinkingSignature: "signed" },
				{ type: "text", text: "one" },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		};
		const events = await openStream()(
			model,
			{
				messages: [
					{ role: "user", content: "one", timestamp: 0 },
					thought,
					{ role: "user", content: "two", timestamp: 0 },
				],
			},
			{},
		);

		expect((await events.result()).errorMessage).toContain("no thinking left");
		expect(bodies.map((body) => body.includes("reasoningContent"))).toEqual([true, false]);
	});

	it("reports an abort as an abort when it lands between the two requests", async () => {
		const controller = new AbortController();
		const { messages, say, server } = await converse({
			replies: ["t1", "t2"].map((thinking) => ({ thinking, text: `after ${thinking}` })),
			describeRejection: (message) => {
				controller.abort();
				return message;
			},
		});
		await say("one");
		rewriteUserText(messages, "one", "changed");

		expect((await say("two", { signal: controller.signal })).stopReason).toBe("aborted");
		expect(server.served).toHaveLength(1);
	});
});
