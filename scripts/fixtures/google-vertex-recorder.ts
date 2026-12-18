import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { streamGoogleVertex } from "../../packages/ai/src/providers/google-vertex.ts";
import type { Api, AssistantMessage, Message, Model, ToolResultMessage } from "../../packages/ai/src/types.ts";

type Text = { type: "text"; text: string; textSignature?: string };
type Think = { type: "thinking"; thinking: string; thinkingSignature?: string };
type Call = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown>; thoughtSignature?: string };
type History =
	| { role: "user"; content: string }
	| { role: "assistant"; content: (Text | Think | Call)[]; api?: Api }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: Text[]; isError: boolean };
type Scenario = { id: string; baseUrl: string; modelId?: string; messages: History[] };

const SIG = "c2lnbmF0dXJl";
const ask: History = { role: "user", content: "read a.txt" };
const next: History = { role: "user", content: "next" };
const said = (api: Api | undefined, ...content: (Text | Think | Call)[]): History => ({
	role: "assistant",
	content,
	...(api && { api }),
});
const think: Think = { type: "thinking", thinking: "plan", thinkingSignature: SIG };
const text: Text = { type: "text", text: "hi", textSignature: SIG };
const call: Call = { type: "toolCall", id: "toolu.01|x", name: "read", arguments: { path: "a.txt" }, thoughtSignature: SIG };
const result: History = { role: "toolResult", toolCallId: "toolu.01|x", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false };
const S = "https://synthetic.invalid";
const url = (id: string, baseUrl: string): Scenario => ({ id, baseUrl, messages: [ask] });

const scenarios: Scenario[] = [
	url("default-location-template", "https://{location}-aiplatform.googleapis.com"),
	url("blank-base", "   "),
	url("empty-base", ""),
	url("plain-host", S),
	url("plain-host-slash", `${S}/`),
	url("v1-path", `${S}/v1`),
	url("v1beta1-trailing", `${S}/api/v1beta1/`),
	url("v2-mid-path", `${S}/v2/proxy`),
	url("v1beta-path", `${S}/v1beta`),
	url("not-a-version", `${S}/v2x`),
	url("version-like-prefix", `${S}/xv1`),
	url("path-slash-no-version", `${S}/proxy/`),
	url("beta-bad-suffix", `${S}/v1betax`),
	url("beta-digits", `${S}/v1beta2`),
	url("padded-base", `  ${S}/v1  `),
	url("vertex-port", "https://synthetic.invalid:8443"),
	{ id: "same-api-default", baseUrl: S, messages: [ask, said(undefined, think, text), next] },
	{ id: "same-api-explicit", baseUrl: S, messages: [ask, said("google-vertex", think, text), next] },
	{ id: "generative-api-is-cross", baseUrl: S, messages: [ask, said("google-generative-ai", think, text), next] },
	{
		id: "claude-cross-api-id",
		baseUrl: S,
		modelId: "claude-synthetic",
		messages: [ask, said("google-generative-ai", call), result],
	},
	{ id: "claude-same-api-id", baseUrl: S, modelId: "claude-synthetic", messages: [ask, said("google-vertex", call), result] },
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
const system = "Synthetic system";
const original = globalThis.fetch;
try {
	const cases = [];
	for (const s of scenarios) {
		const baseUrl = s.baseUrl;
		const model: Model<"google-vertex"> = {
			id: s.modelId ?? "gemini-2.5-synthetic",
			name: "Synthetic",
			api: "google-vertex",
			provider: "synthetic",
			baseUrl,
			reasoning: false,
			input: ["text"],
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
				api: h.api ?? model.api,
				provider: model.provider,
				model: model.id,
				stopReason: h.content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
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
		const stream = streamGoogleVertex(model, { systemPrompt: system, messages }, { apiKey: "faux-key", maxTokens: 64 });
		for await (const _ of stream) {
		}
		const outcome = await stream.result();
		if (!request || outcome.stopReason === "error")
			throw new Error(`recording failed: ${s.id}: ${outcome.errorMessage ?? ""}`);
		const input = {
			baseUrl,
			provider: model.provider,
			api: model.api,
			model: model.id,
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
			"scripts/fixtures/google-vertex-recorder.ts",
			"packages/ai/src/providers/google-vertex.ts",
			"packages/ai/src/providers/google-shared.ts",
			"packages/ai/src/providers/transform-messages.ts",
			"packages/ai/src/utils/sanitize-unicode.ts",
			"node_modules/@google/genai/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	console.log(JSON.stringify({ schema: "omk.google-vertex-request.v1", source, cases }));
} finally {
	globalThis.fetch = original;
}
