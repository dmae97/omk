import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { streamGoogle } from "../../packages/ai/src/providers/google.ts";
import type { AssistantMessage, Message, Model, Tool, ToolResultMessage } from "../../packages/ai/src/types.ts";

type Text = { type: "text"; text: string; textSignature?: string };
type Think = { type: "thinking"; thinking: string; thinkingSignature?: string; redacted?: boolean };
type Call = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown>; thoughtSignature?: string };
type Stop = AssistantMessage["stopReason"];
type History =
	| { role: "user"; content: string | Text[] }
	| { role: "assistant"; content: (Text | Think | Call)[]; stopReason?: Stop; provider?: string; model?: string }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: Text[]; isError: boolean };
type Scenario = { id: string; modelId?: string; messages: History[]; tools?: boolean };

const SIG = "c2lnbmF0dXJl";
const t = (text: string, textSignature?: string): Text => ({ type: "text", text, ...(textSignature && { textSignature }) });
const think = (thinking: string, thinkingSignature?: string, redacted?: boolean): Think => ({
	type: "thinking",
	thinking,
	...(thinkingSignature && { thinkingSignature }),
	...(redacted && { redacted }),
});
const call = (id: string, thoughtSignature?: string): Call => ({
	type: "toolCall",
	id,
	name: "read",
	arguments: { path: "a.txt" },
	...(thoughtSignature && { thoughtSignature }),
});
const ask = { role: "user", content: "read a.txt" } as const;
const said = (from: { provider?: string; model?: string }, ...content: (Text | Think | Call)[]): History => ({
	role: "assistant",
	content,
	stopReason: content.some((c) => c.type === "toolCall") ? "toolUse" : "stop",
	...from,
});
const same = {};
const other = { model: "other-gemini" };
const otherProvider = { provider: "other-provider" };
const result = (toolCallId: string): History => ({
	role: "toolResult",
	toolCallId,
	toolName: "read",
	content: [t("ok")],
	isError: false,
});
const next: History = { role: "user", content: "next" };

const scenarios: Scenario[] = [
	{ id: "same-text-signature", messages: [ask, said(same, t("hi", SIG)), next] },
	{ id: "same-empty-text-signature", messages: [ask, said(same, t("", SIG), t("after")), next] },
	{ id: "same-blank-text-signature", messages: [ask, said(same, t(" \n", SIG)), next] },
	{ id: "padded-signature", messages: [ask, said(same, t("hi", "c2lnbg==")), next] },
	{ id: "bad-length-signature", messages: [ask, said(same, t("hi", "abc")), next] },
	{ id: "bad-alphabet-signature", messages: [ask, said(same, t("hi", "ab-_")), next] },
	{ id: "padding-only-signature", messages: [ask, said(same, t("hi", "====")), next] },
	{ id: "empty-text-bad-signature", messages: [ask, said(same, t("", "abc"), t("kept")), next] },
	{ id: "same-thinking-signature", messages: [ask, said(same, think("plan", SIG), t("hi")), next] },
	{ id: "same-thinking-no-signature", messages: [ask, said(same, think("plan"), t("hi")), next] },
	{ id: "same-empty-thinking-signature", messages: [ask, said(same, think("", SIG), t("hi")), next] },
	{ id: "same-empty-thinking-dropped", messages: [ask, said(same, think(" "), t("hi")), next] },
	{ id: "same-redacted-thinking", messages: [ask, said(same, think("", SIG, true), t("hi")), next] },
	{ id: "same-call-signature", messages: [ask, said(same, call("c1", SIG)), result("c1")] },
	{ id: "same-mixed-signatures", messages: [ask, said(same, think("p", SIG), t("r", SIG), call("c1", SIG)), result("c1")] },
	{ id: "cross-text-signature", messages: [ask, said(other, t("hi", SIG)), next] },
	{ id: "cross-empty-text-signature", messages: [ask, said(other, t("", SIG), t("x")), next] },
	{ id: "cross-thinking-to-text", messages: [ask, said(other, think("plan", SIG), t("hi")), next] },
	{ id: "cross-empty-thinking", messages: [ask, said(other, think("", SIG)), next] },
	{ id: "cross-redacted-thinking", messages: [ask, said(other, think("", SIG, true), t("hi")), next] },
	{ id: "cross-call-signature", messages: [ask, said(other, call("c1", SIG)), result("c1")] },
	{ id: "cross-provider-same-id", messages: [ask, said(otherProvider, think("plan", SIG), call("c1", SIG)), result("c1")] },
	{
		id: "cross-claude-id-normalized",
		modelId: "claude-synthetic",
		messages: [ask, said({ model: "claude-other" }, call("toolu.01|x", SIG)), result("toolu.01|x")],
	},
	{
		id: "cross-gpt-oss-long-id",
		modelId: "gpt-oss-synthetic",
		messages: [ask, said({ provider: "openai" }, call(`id:${"x".repeat(80)}`)), result(`id:${"x".repeat(80)}`), next],
	},
	{
		id: "same-claude-id-raw",
		modelId: "claude-synthetic",
		messages: [ask, said(same, call("toolu.01|x", SIG)), result("toolu.01|x")],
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
const readTool = { name: "read", description: "Synthetic read", properties: { path: { type: "string" } }, required: ["path"] };
const original = globalThis.fetch;
try {
	const cases = [];
	for (const s of scenarios) {
		const model: Model<"google-generative-ai"> = {
			id: s.modelId ?? "synthetic-gemini",
			name: "Synthetic",
			api: "google-generative-ai",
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
				api: model.api,
				provider: h.provider ?? model.provider,
				model: h.model ?? model.id,
				stopReason: h.stopReason ?? "stop",
				timestamp: 0,
				usage: zero,
			} satisfies AssistantMessage;
		});
		const tools: Tool[] | undefined = s.tools
			? [
					{
						name: readTool.name,
						description: readTool.description,
						parameters: {
							type: "object",
							properties: readTool.properties,
							required: readTool.required,
						} as unknown as Tool["parameters"],
					},
				]
			: undefined;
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
		const stream = streamGoogle(model, { systemPrompt: system, messages, tools }, { apiKey: "faux-key", maxTokens: 64 });
		for await (const _ of stream) {
		}
		const outcome = await stream.result();
		if (!request || outcome.stopReason === "error" || !request.url.startsWith(`${baseUrl}/`))
			throw new Error(`recording failed: ${s.id}: ${outcome.errorMessage ?? ""}`);
		const input = {
			baseUrl,
			provider: model.provider,
			model: model.id,
			reasoning: false,
			system,
			messages: s.messages,
			tools: s.tools ? [readTool] : [],
			maxTokens: 64,
		};
		cases.push({ id: s.id, input, request });
	}
	const source = Object.fromEntries(
		[
			"scripts/fixtures/google-signature-recorder.ts",
			"packages/ai/src/providers/google.ts",
			"packages/ai/src/providers/google-shared.ts",
			"packages/ai/src/providers/transform-messages.ts",
			"packages/ai/src/utils/sanitize-unicode.ts",
			"node_modules/@google/genai/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	console.log(JSON.stringify({ schema: "omk.google-signature-request.v1", source, cases }));
} finally {
	globalThis.fetch = original;
}
