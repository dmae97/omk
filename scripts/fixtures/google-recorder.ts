import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type GoogleOptions, streamGoogle } from "../../packages/ai/src/providers/google.ts";
import type { AssistantMessage, Message, Model, Tool, UserMessage } from "../../packages/ai/src/types.ts";

type Text = { type: "text"; text: string };
type History = { role: "user"; content: string | Text[] } | { role: "assistant"; content: Text[] };
type Spec = { name: string; properties: unknown; required?: string[] };
type Thinking = NonNullable<GoogleOptions["thinking"]>;
type Scenario = {
	id: string;
	modelId?: string;
	baseUrl?: string;
	reasoning?: boolean;
	system?: string;
	messages?: History[];
	tools?: Spec[];
	maxTokens?: number;
	temperature?: number;
	toolChoice?: GoogleOptions["toolChoice"];
	thinking?: Thinking;
};

const t = (text: string): Text => ({ type: "text", text });
const read: Spec = { name: "read", properties: { path: { type: "string" } }, required: ["path"] };
const scenarios: Scenario[] = [
	{ id: "basic" },
	{ id: "empty-system", system: "" },
	{ id: "no-max-tokens", maxTokens: undefined },
	{ id: "zero-max-tokens", maxTokens: 0 },
	{ id: "temperature", temperature: 0.7 },
	{ id: "temperature-zero", temperature: 0 },
	{ id: "temperature-only", temperature: 1e-7, maxTokens: undefined },
	{
		id: "tools",
		tools: [
			{
				name: "write",
				properties: { path: { type: "string" }, content: { type: "string" } },
				required: ["path", "content"],
			},
			read,
		],
	},
	{ id: "tools-without-choice", tools: [read], toolChoice: undefined },
	{ id: "choice-auto", tools: [read], toolChoice: "auto" },
	{ id: "choice-none", tools: [read], toolChoice: "none" },
	{ id: "choice-any", tools: [read], toolChoice: "any" },
	{ id: "choice-without-tools", toolChoice: "any" },
	{ id: "thinking-budget", reasoning: true, thinking: { enabled: true, budgetTokens: 2048 } },
	{ id: "thinking-dynamic", reasoning: true, thinking: { enabled: true, budgetTokens: -1 } },
	{ id: "thinking-level", reasoning: true, modelId: "gemini-3-pro-preview", thinking: { enabled: true, level: "HIGH" } },
	{ id: "thinking-include-only", reasoning: true, thinking: { enabled: true } },
	{ id: "thinking-non-reasoning", reasoning: false, thinking: { enabled: true, budgetTokens: 2048 } },
	{ id: "thinking-off-budget", reasoning: true, thinking: { enabled: false } },
	{ id: "thinking-off-pro", reasoning: true, modelId: "gemini-3-pro-preview", thinking: { enabled: false } },
	{ id: "thinking-off-flash", reasoning: true, modelId: "gemini-3-flash-preview", thinking: { enabled: false } },
	{ id: "thinking-off-non-reasoning", reasoning: false, thinking: { enabled: false } },
	{
		id: "history",
		messages: [
			{ role: "user", content: "first" },
			{ role: "assistant", content: [t("one "), t("  "), t("two")] },
			{ role: "user", content: [t("block a"), t("block b")] },
			{ role: "user", content: [] },
			{ role: "assistant", content: [t(" \t")] },
			{ role: "assistant", content: [t("\uFEFF")] },
			{ role: "assistant", content: [t("\u0085")] },
			{ role: "assistant", content: [] },
			{ role: "user", content: "" },
		],
	},
	{ id: "base-trailing-slash", baseUrl: "https://synthetic.invalid/v1beta/" },
	{ id: "base-loopback-port", baseUrl: "http://127.0.0.1:8080/google/v1beta" },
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
const original = globalThis.fetch;
try {
	const cases = [];
	for (const s of scenarios) {
		const baseUrl = s.baseUrl ?? "https://synthetic.invalid/v1beta";
		const model: Model<"google-generative-ai"> = {
			id: s.modelId ?? "synthetic-gemini",
			name: "Synthetic",
			api: "google-generative-ai",
			provider: "synthetic",
			baseUrl,
			reasoning: s.reasoning ?? false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 64,
		};
		const history = s.messages ?? [{ role: "user", content: "Hello 🌍" }];
		const messages: Message[] = history.map((h) =>
			h.role === "user"
				? ({ role: "user", content: h.content, timestamp: 0 } satisfies UserMessage)
				: ({
						role: "assistant",
						content: h.content,
						api: model.api,
						provider: model.provider,
						model: model.id,
						stopReason: "stop",
						timestamp: 0,
						usage: zero,
					} satisfies AssistantMessage),
		);
		const tools: Tool[] | undefined = s.tools?.map((x) => ({
			name: x.name,
			description: `Synthetic ${x.name}`,
			parameters: { type: "object", properties: x.properties, required: x.required ?? [] } as unknown as Tool["parameters"],
		}));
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
		const maxTokens = Object.hasOwn(s, "maxTokens") ? s.maxTokens : 64;
		const system = s.system ?? "Synthetic system 한글";
		const stream = streamGoogle(
			model,
			{ systemPrompt: system, messages, tools },
			{ apiKey: "faux-key", maxTokens, temperature: s.temperature, toolChoice: s.toolChoice, thinking: s.thinking },
		);
		for await (const _ of stream) {
		}
		const result = await stream.result();
		if (
			!request ||
			result.stopReason === "error" ||
			!/^https:\/\/synthetic\.invalid\/|^http:\/\/127\.0\.0\.1:8080\//.test(request.url)
		)
			throw new Error(`recording failed: ${s.id}: ${result.errorMessage ?? ""}`);
		const input = {
			baseUrl,
			model: model.id,
			reasoning: model.reasoning,
			system,
			messages: history,
			tools: (s.tools ?? []).map((x) => ({
				name: x.name,
				description: `Synthetic ${x.name}`,
				properties: x.properties,
				required: x.required ?? [],
			})),
			...(maxTokens === undefined ? {} : { maxTokens }),
			...(s.temperature === undefined ? {} : { temperature: s.temperature }),
			...(s.toolChoice === undefined ? {} : { toolChoice: s.toolChoice }),
			...(s.thinking === undefined ? {} : { thinking: s.thinking }),
		};
		cases.push({ id: s.id, input, request });
	}
	const source = Object.fromEntries(
		[
			"scripts/fixtures/google-recorder.ts",
			"packages/ai/src/providers/google.ts",
			"packages/ai/src/providers/google-shared.ts",
			"packages/ai/src/providers/google-thinking-disable.ts",
			"packages/ai/src/providers/transform-messages.ts",
			"packages/ai/src/utils/sanitize-unicode.ts",
			"node_modules/@google/genai/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	console.log(JSON.stringify({ schema: "omk.google-request.v1", source, cases }));
} finally {
	globalThis.fetch = original;
}
