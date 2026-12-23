import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { streamGoogle } from "../../packages/ai/src/providers/google.ts";
import type { AssistantMessage, Message, Model, ToolResultMessage } from "../../packages/ai/src/types.ts";

type Text = { type: "text"; text: string };
type Image = { type: "image"; data: string; mimeType: string };
type Call = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
type History =
	| { role: "user"; content: string | (Text | Image)[] }
	| { role: "assistant"; content: Call[] }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: (Text | Image)[]; isError: boolean };
type Scenario = { id: string; modelId: string; vision: boolean; messages: History[] };

const USER_PH = "(image omitted: model does not support images)";
const t = (text: string): Text => ({ type: "text", text });
const img = (mimeType = "image/png", data = "aW1n"): Image => ({ type: "image", data, mimeType });
const call = (id: string): Call => ({ type: "toolCall", id, name: "read", arguments: { path: "a.txt" } });
const ask: History = { role: "user", content: "read a.txt" };
const user = (...content: (Text | Image)[]): History => ({ role: "user", content });
const calls = (...ids: string[]): History => ({ role: "assistant", content: ids.map(call) });
const result = (toolCallId: string, content: (Text | Image)[], isError = false): History => ({
	role: "toolResult",
	toolCallId,
	toolName: "read",
	content,
	isError,
});
const tool = (id: string, modelId: string, vision: boolean, content: (Text | Image)[], isError = false): Scenario => ({
	id,
	modelId,
	vision,
	messages: [ask, calls("c1"), result("c1", content, isError)],
});
const G3 = "gemini-3-synthetic";
const G2 = "gemini-2.5-synthetic";

const scenarios: Scenario[] = [
	{ id: "user-image-vision", modelId: G3, vision: true, messages: [user(t("look"), img())] },
	{ id: "user-image-only-vision", modelId: G3, vision: true, messages: [user(img("image/jpeg"))] },
	{ id: "user-image-no-vision", modelId: G3, vision: false, messages: [user(t("look"), img())] },
	{ id: "user-images-collapse", modelId: G3, vision: false, messages: [user(img(), img(), t("x"), img())] },
	{ id: "user-placeholder-then-image", modelId: G3, vision: false, messages: [user(t(USER_PH), img())] },
	{ id: "user-empty-blocks", modelId: G3, vision: true, messages: [user(), ask] },
	tool("tool-image-gemini3", G3, true, [t("shot"), img()]),
	tool("tool-image-only-gemini3", G3, true, [img()]),
	tool("tool-image-error-gemini3", G3, true, [t("bad"), img()], true),
	tool("tool-image-gemini2", G2, true, [t("shot"), img()]),
	tool("tool-images-only-gemini2", G2, true, [img(), img("image/jpeg", "anBn")]),
	tool("tool-image-error-gemini2", G2, true, [img()], true),
	{
		id: "tool-images-two-results-gemini2",
		modelId: G2,
		vision: true,
		messages: [ask, calls("c1", "c2"), result("c1", [img()]), result("c2", [t("two"), img()])],
	},
	{
		id: "tool-images-two-results-gemini3",
		modelId: G3,
		vision: true,
		messages: [ask, calls("c1", "c2"), result("c1", [img()]), result("c2", [t("two"), img()])],
	},
	tool("tool-image-live-2", "gemini-live-2.5-synthetic", true, [img()]),
	tool("tool-image-upper-gemini2", "Gemini-2-Synthetic", true, [img()]),
	tool("tool-image-gemini10", "gemini-10-synthetic", true, [img()]),
	tool("tool-image-gemini300", "gemini-300-synthetic", true, [img()]),
	tool("tool-image-gemini-no-version", "gemini-pro-synthetic", true, [img()]),
	tool("tool-image-gemini-live-no-version", "gemini-live-synthetic", true, [img()]),
	tool("tool-image-gemini-zero-padded", "gemini-02-synthetic", true, [img()]),
	tool("tool-image-claude", "claude-synthetic", true, [t("shot"), img()]),
	tool("tool-image-no-vision", G3, false, [t("shot"), img()]),
	tool("tool-images-no-vision-collapse", G2, false, [img(), img()]),
	tool("tool-text-only-gemini2", G2, true, [t("ok")]),
	tool("tool-empty-content-gemini2", G2, true, []),
	{
		id: "mixed-no-vision",
		modelId: G2,
		vision: false,
		messages: [user(t("see"), img()), calls("c1"), result("c1", [img(), t("tail")])],
	},
];

const wire =
	'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP","index":0}],"responseId":"r"}\r\n\r\n';
const zero = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const baseUrl = "https://synthetic.invalid/v1beta";
const system = "Synthetic system";
const original = globalThis.fetch;
try {
	const cases = [];
	for (const s of scenarios) {
		const model: Model<"google-generative-ai"> = {
			id: s.modelId,
			name: "Synthetic",
			api: "google-generative-ai",
			provider: "synthetic",
			baseUrl,
			reasoning: false,
			input: s.vision ? ["text", "image"] : ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 64,
		};
		const messages: Message[] = s.messages.map((h) => {
			if (h.role === "user") return { role: "user", content: h.content, timestamp: 0 };
			if (h.role === "toolResult") return { ...h, timestamp: 0 } satisfies ToolResultMessage;
			return {
				role: "assistant",
				content: h.content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "toolUse",
				timestamp: 0,
				usage: zero,
			} satisfies AssistantMessage;
		});
		let request: { url: string; method: string; headers: Record<string, string>; body: unknown } | undefined;
		globalThis.fetch = async (url, init) => {
			if (request) throw new Error("unexpected retry");
			const headers = Object.fromEntries(
				[...new Headers(init?.headers)].filter(([k]) => k !== "user-agent" && k !== "x-goog-api-client"),
			);
			if (headers["x-goog-api-key"] !== "faux-key") throw new Error("non-synthetic credentials refused");
			request = { url: String(url), method: String(init?.method), headers, body: init?.body };
			return new Response(wire, { headers: { "content-type": "text/event-stream" } });
		};
		const stream = streamGoogle(model, { systemPrompt: system, messages }, { apiKey: "faux-key", maxTokens: 64 });
		for await (const _ of stream) {
		}
		const outcome = await stream.result();
		if (!request || outcome.stopReason === "error" || !request.url.startsWith(`${baseUrl}/`))
			throw new Error(`recording failed: ${s.id}: ${outcome.errorMessage ?? ""}`);
		const input = {
			baseUrl,
			provider: model.provider,
			model: model.id,
			vision: s.vision,
			reasoning: false,
			system,
			messages: s.messages,
			tools: [],
			maxTokens: 64,
		};
		cases.push({ id: s.id, input, request });
	}
	const source = Object.fromEntries(
		[
			"scripts/fixtures/google-image-recorder.ts",
			"packages/ai/src/providers/google.ts",
			"packages/ai/src/providers/google-shared.ts",
			"packages/ai/src/providers/transform-messages.ts",
			"packages/ai/src/utils/sanitize-unicode.ts",
			"node_modules/@google/genai/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	console.log(JSON.stringify({ schema: "omk.google-image-request.v1", source, cases }));
} finally {
	globalThis.fetch = original;
}
