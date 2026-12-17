import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { streamAnthropic } from "../src/providers/anthropic.ts";
import type { AssistantMessage, Context, Model, ToolResultMessage, Usage } from "../src/types.ts";

// Anthropic prompt caching matches on the byte prefix of system + tools + messages.
// A settled turn must therefore serialize to identical bytes on every later request;
// only the moving `cache_control` breakpoint marker is allowed to differ.

const TURNS = 5;

function createModel(baseUrl: string): Model<"anthropic-messages"> {
	return {
		id: "claude-opus-4-8",
		name: "Claude Opus 4.8",
		api: "anthropic-messages",
		provider: "test-anthropic",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 32000,
	};
}

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantTurn(turn: number): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text: `turn ${turn}: 한국어 🙈 "quoted" \\ back\u2028sep` },
			{
				type: "toolCall",
				id: `toolu_${turn}`,
				name: "lookup",
				// Non-alphabetical keys, floats and unicode stress serialization order and escaping.
				arguments: { zeta: 0.1 + 0.2, alpha: 1e21, mid: { y: [3, "é"], b: null }, path: `src/파일-${turn}.ts` },
			},
		],
		api: "anthropic-messages",
		provider: "test-anthropic",
		model: "claude-opus-4-8",
		usage: zeroUsage(),
		stopReason: "toolUse",
		timestamp: 1_700_000_000_000 + turn,
	};
}

function toolResultTurn(turn: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `toolu_${turn}`,
		toolName: "lookup",
		content: [{ type: "text", text: `result ${turn}\n\ttabbed 🙈` }],
		isError: false,
		timestamp: 1_700_000_000_100 + turn,
	};
}

async function captureRawBody(context: Context): Promise<string> {
	let raw: string | undefined;
	const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		raw = Buffer.concat(chunks).toString("utf8");
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		const stream = streamAnthropic(createModel(`http://127.0.0.1:${port}`), context, {
			apiKey: "test-key",
			cacheRetention: "short",
		});
		for await (const event of stream) {
			if (event.type === "done" || event.type === "error") break;
		}
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
	if (raw === undefined) throw new Error("Anthropic request was not captured");
	return raw;
}

function stripCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripCacheControl);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value)) {
			if (key !== "cache_control") out[key] = stripCacheControl(inner);
		}
		return out;
	}
	return value;
}

interface WireView {
	head: string;
	messages: string[];
	hasTrailingBreakpoint: boolean;
}

function wireView(raw: string): WireView {
	const body = JSON.parse(raw) as { system?: unknown; tools?: unknown; messages: unknown[] };
	const last = JSON.stringify(body.messages[body.messages.length - 1]);
	return {
		head: JSON.stringify(stripCacheControl({ system: body.system, tools: body.tools })),
		messages: body.messages.map((message) => JSON.stringify(stripCacheControl(message))),
		hasTrailingBreakpoint: last.includes('"cache_control"'),
	};
}

function prefixSha256(view: WireView, count: number): string {
	const hash = createHash("sha256").update(view.head).update("\n");
	for (const message of view.messages.slice(0, count)) hash.update(message).update("\n");
	return hash.digest("hex");
}

describe("Anthropic prompt-cache prefix byte invariance", () => {
	it(`keeps settled-turn bytes identical across ${TURNS} consecutive tool-loop requests`, async () => {
		const context: Context = {
			systemPrompt: "You are a coding agent. 규칙: 바이트 불변.",
			tools: [
				{
					name: "lookup",
					description: "Look something up",
					parameters: Type.Object({ path: Type.String(), depth: Type.Optional(Type.Number()) }),
				},
			],
			messages: [{ role: "user", content: "start 🙈", timestamp: 1_700_000_000_000 }],
		};

		const views: WireView[] = [];
		for (let turn = 0; turn < TURNS; turn++) {
			views.push(wireView(await captureRawBody(context)));
			context.messages.push(assistantTurn(turn), toolResultTurn(turn));
		}

		for (let turn = 1; turn < TURNS; turn++) {
			const previous = views[turn - 1];
			const current = views[turn];
			const settled = previous.messages.length;

			expect(previous.hasTrailingBreakpoint).toBe(true);
			expect(current.messages.length).toBe(settled + 2);
			expect(current.head).toBe(previous.head);
			expect(current.messages.slice(0, settled)).toEqual(previous.messages);
			expect(prefixSha256(current, settled)).toBe(prefixSha256(previous, settled));
		}
	});
});
