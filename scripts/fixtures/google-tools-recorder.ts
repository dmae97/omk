import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { streamGoogle } from "../../packages/ai/src/providers/google.ts";
import type { AssistantMessage, Message, Model, Tool, ToolResultMessage } from "../../packages/ai/src/types.ts";

type Text = { type: "text"; text: string };
type Call = { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
type Stop = AssistantMessage["stopReason"];
type History =
	| { role: "user"; content: string | Text[] }
	| { role: "assistant"; content: (Text | Call)[]; stopReason?: Stop }
	| { role: "toolResult"; toolCallId: string; toolName: string; content: Text[]; isError: boolean };
type Scenario = { id: string; modelId?: string; messages: History[]; tools?: boolean };

const t = (text: string): Text => ({ type: "text", text });
const call = (id: string, args: Record<string, unknown> = { path: "a.txt" }, name = "read"): Call => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const ask = { role: "user", content: "read a.txt" } as const;
const says = (...content: (Text | Call)[]): History => ({ role: "assistant", content, stopReason: "toolUse" });
const result = (toolCallId: string, content: Text[] = [t("ok")], isError = false, toolName = "read"): History => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content,
	isError,
});
const done: History = { role: "assistant", content: [t("done")], stopReason: "stop" };

const scenarios: Scenario[] = [
	{ id: "call-and-result", messages: [ask, says(t("Reading."), call("call_1")), result("call_1"), done] },
	{ id: "error-result", messages: [ask, says(call("call_1")), result("call_1", [t("ENOENT")], true), done] },
	{
		id: "parallel-results-merge",
		messages: [ask, says(call("c1"), call("c2", { path: "b.txt" })), result("c1"), result("c2", [t("b")]), done],
	},
	{ id: "empty-result", messages: [ask, says(call("call_1")), result("call_1", []), done] },
	{ id: "multiline-result", messages: [ask, says(call("call_1")), result("call_1", [t("one"), t(""), t("three")])] },
	{ id: "unicode-result", messages: [ask, says(call("call_1")), result("call_1", [t("한글 🌍\n\t\"q\"")])] },
	{ id: "empty-arguments", messages: [ask, says(call("call_1", {})), result("call_1")] },
	{
		id: "nested-arguments",
		messages: [
			ask,
			says(call("call_1", { z: { y: 1, x: [true, null, "s"] }, a: 1.5, "1": -0.25, b: "ü", e: {} })),
			result("call_1"),
		],
	},
	{ id: "orphan-before-user", messages: [ask, says(call("call_1")), { role: "user", content: "never mind" }, done] },
	{ id: "orphan-at-end", messages: [ask, says(call("call_1"))] },
	{ id: "partial-results", messages: [ask, says(call("c1"), call("c2")), result("c2"), done] },
	{ id: "orphan-before-assistant", messages: [ask, says(call("c1")), done] },
	{
		id: "dropped-error-assistant",
		messages: [ask, { role: "assistant", content: [call("bad")], stopReason: "error" }, result("bad"), done],
	},
	{
		id: "dropped-aborted-assistant",
		messages: [ask, { role: "assistant", content: [t("partial"), call("ab")], stopReason: "aborted" }, result("ab")],
	},
	{ id: "stale-result", messages: [ask, result("ghost"), done] },
	{ id: "trimmed-result-id", messages: [ask, says(call("call_1")), result("  call_1 \n"), done] },
	{ id: "empty-call-id", messages: [ask, says(call("")), result(""), done] },
	{ id: "duplicate-result", messages: [ask, says(call("c1")), result("c1"), result("c1", [t("again")]), done] },
	{
		id: "two-rounds",
		messages: [ask, says(call("c1")), result("c1"), says(t("next"), call("c2", { path: "b" })), result("c2"), done],
	},
	{ id: "result-then-user", messages: [ask, says(call("c1")), result("c1"), { role: "user", content: "and?" }] },
	{ id: "blank-text-with-call", messages: [ask, says(t(""), t(" \n"), call("c1")), result("c1")] },
	{ id: "claude-ids", modelId: "claude-synthetic", messages: [ask, says(call("toolu_01")), result("toolu_01"), done] },
	{ id: "gpt-oss-ids", modelId: "gpt-oss-synthetic", messages: [ask, says(call("c-1"), call("c_2")), result("c-1")] },
	{ id: "with-tools", tools: true, messages: [ask, says(call("c1")), result("c1", [t("x")], false, "read"), done] },
	{ id: "other-tool-name", messages: [ask, says(call("c1", { cmd: "ls" }, "bash")), result("c1", [t("a b")], false, "bash")] },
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
				provider: model.provider,
				model: model.id,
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
			"scripts/fixtures/google-tools-recorder.ts",
			"packages/ai/src/providers/google.ts",
			"packages/ai/src/providers/google-shared.ts",
			"packages/ai/src/providers/transform-messages.ts",
			"packages/ai/src/utils/sanitize-unicode.ts",
			"node_modules/@google/genai/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	console.log(JSON.stringify({ schema: "omk.google-tools-request.v1", source, cases }));
} finally {
	globalThis.fetch = original;
}
