import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { streamOpenAICompletions } from "../../packages/ai/src/providers/openai-completions.ts";
import type { Model } from "../../packages/ai/src/types.ts";

// Each scenario is the raw Chat Completions SSE body (a string, or byte reads that may split
// UTF-8 sequences and end in a transport error or abort); the oracle is the event list
// streamOpenAICompletions produces. `partial`, `timestamp` and `usage.cost` are dropped: partial
// aliases the final message, the clock is not parsing, cost is the pricing table.
type End = { kind: "error"; message: string } | { kind: "abort"; message?: string };
type Scenario = { id: string; provider?: string; baseUrl?: string } & (
	| { sse: string }
	| { pieces: number[][]; end?: End }
);

const ev = (chunk: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(chunk)}\n\n`;
const DONE = "data: [DONE]\n\n";
const chunk = (delta: Record<string, unknown> | undefined, finish?: string | null, extra: Record<string, unknown> = {}) => ({
	id: "chatcmpl-1",
	object: "chat.completion.chunk",
	model: "synthetic-model",
	choices: [{ index: 0, ...(delta && { delta }), finish_reason: finish ?? null }],
	...extra,
});
const text = (content: string, finish?: string) => ev(chunk({ content }, finish));
const tc = (index: number | undefined, id: string | undefined, name: string | undefined, args?: string) => ({
	...(index !== undefined && { index }),
	...(id !== undefined && { id }),
	type: "function",
	function: { ...(name !== undefined && { name }), ...(args !== undefined && { arguments: args }) },
});
const calls = (...toolCalls: unknown[]) => ev(chunk({ tool_calls: toolCalls }));
const stop = (reason = "stop", extra: Record<string, unknown> = {}) => ev(chunk({}, reason, extra));
const usage = (u: Record<string, unknown>) => ev({ id: "chatcmpl-1", choices: [], usage: u });
const utf8 = (s: string) => [...new TextEncoder().encode(s)];
const at = (body: string, needle: string, offset: number) => {
	const bytes = utf8(body);
	const index = utf8(body.slice(0, body.indexOf(needle))).length + offset;
	return [bytes.slice(0, index), bytes.slice(index)];
};

const scenarios: Scenario[] = [
	{ id: "text", sse: text("hel") + text("lo") + stop() + DONE },
	{ id: "empty-and-null-content", sse: ev(chunk({ content: "" })) + ev(chunk({ content: null, role: "assistant" })) + text("x") + stop() + DONE },
	{ id: "no-finish-reason", sse: text("cut") + DONE },
	{ id: "finish-length", sse: text("cut") + stop("length") + DONE },
	{ id: "finish-end-alias", sse: text("a") + stop("end") + DONE },
	{ id: "finish-function-call", sse: text("a") + stop("function_call") + DONE },
	{ id: "finish-content-filter", sse: text("a") + stop("content_filter") + DONE },
	{ id: "finish-unknown", sse: text("a") + stop("brand_new") + DONE },
	{ id: "error-then-stop-keeps-message", sse: stop("network_error") + stop("stop") + DONE },
	{ id: "reasoning-content", sse: ev(chunk({ reasoning_content: "think" })) + ev(chunk({ reasoning_content: "ing" })) + text("ans") + stop() + DONE },
	{ id: "reasoning-first-non-empty", sse: ev(chunk({ reasoning_content: "", reasoning: "r", reasoning_text: "t" })) + stop() + DONE },
	{ id: "reasoning-text-field", sse: ev(chunk({ reasoning_text: "t" })) + ev(chunk({ reasoning: "r" })) + stop() + DONE },
	{ id: "opencode-go-reasoning", provider: "opencode-go", sse: ev(chunk({ reasoning: "r" })) + stop() + DONE },
	{ id: "text-thinking-interleaved", sse: text("a") + ev(chunk({ reasoning: "r" })) + text("b") + stop() + DONE },
	{ id: "tool-call-streamed-args", sse: calls(tc(0, "call_1", "read", '{"pa')) + calls(tc(0, undefined, undefined, 'th":"a.txt"}')) + stop("tool_calls") + DONE },
	{ id: "tool-call-key-order", sse: calls(tc(0, "c", "f", '{"b":1,"a":2,"10":3,"2":{"y":1,"x":2},"n":1.50}')) + stop("tool_calls") + DONE },
	{ id: "tool-calls-parallel", sse: calls(tc(0, "c1", "a", "{}"), tc(1, "c2", "b", '{"x":')) + calls(tc(1, undefined, undefined, "1}")) + stop("tool_calls") + DONE },
	{ id: "tool-call-no-index-by-id", sse: calls(tc(undefined, "c1", "a", '{"x"')) + calls(tc(undefined, "c1", undefined, ":1}")) + stop("tool_calls") + DONE },
	{ id: "tool-call-late-id-and-name", sse: calls(tc(0, undefined, undefined, "{}")) + calls(tc(0, "c9", "late")) + stop("tool_calls") + DONE },
	{ id: "tool-call-late-index", sse: calls(tc(undefined, "c1", "a", "{")) + calls(tc(3, "c1", undefined, "}")) + calls(tc(3, undefined, undefined, "")) + stop("tool_calls") + DONE },
	{ id: "tool-call-second-id-kept-first", sse: calls(tc(0, "c1", "a", "{")) + calls(tc(0, "c2", "b", "}")) + calls(tc(undefined, "c2", undefined, "")) + stop("tool_calls") + DONE },
	{ id: "tool-call-truncated-args", sse: calls(tc(0, "c1", "a", '{"x":"unfin')) + stop("length") + DONE },
	{ id: "tool-call-invalid-args", sse: calls(tc(0, "c1", "a", "not json")) + stop("tool_calls") + DONE },
	{ id: "tool-call-control-chars", sse: calls(tc(0, "c1", "a", '{"s":"a\nb\\q"}')) + stop("tool_calls") + DONE },
	{ id: "text-then-tool-call", sse: text("let me") + calls(tc(0, "c1", "read", "{}")) + text(" more") + stop("tool_calls") + DONE },
	{
		id: "reasoning-details-signature",
		sse: calls(tc(0, "c1", "a", "{}")) + ev(chunk({ reasoning_details: [{ type: "reasoning.encrypted", id: "c1", data: "enc", format: "x", index: 0 }, { type: "reasoning.text", id: "c1", text: "t" }, { type: "reasoning.encrypted", id: "nope", data: "d" }] })) + stop("tool_calls") + DONE,
	},
	{ id: "usage-basic", sse: text("u") + stop("stop", { usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107, prompt_tokens_details: { cached_tokens: 30 } } }) + DONE },
	{ id: "usage-separate-chunk", sse: text("u") + stop() + usage({ prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 4, prompt_tokens_details: { cache_write_tokens: 3 } }) + DONE },
	{ id: "usage-choice-fallback", sse: text("u") + ev({ id: "x", choices: [{ index: 0, delta: {}, finish_reason: "stop", usage: { prompt_tokens: 5, completion_tokens: 1 } }] }) + DONE },
	{ id: "usage-negative-float", sse: stop("stop", { usage: { prompt_tokens: -1, completion_tokens: 2.5, prompt_tokens_details: { cached_tokens: 9 } } }) + DONE },
	{ id: "usage-xai-reasoning", provider: "xai", sse: stop("stop", { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 40, completion_tokens_details: { reasoning_tokens: 30 }, cost_in_usd_ticks: 5000000000 } }) + DONE },
	{ id: "usage-xai-no-total", provider: "xai", sse: stop("stop", { usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 7 } } }) + DONE },
	{ id: "usage-xai-by-base-url", baseUrl: "https://api.x.ai/v1", sse: stop("stop", { usage: { prompt_tokens: 1, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 2 } } }) + DONE },
	{ id: "response-id-and-model", sse: ev({ ...chunk({ content: "a" }), id: "" }) + ev({ ...chunk({}, "stop"), id: "second", model: "routed-model" }) + ev({ ...chunk({}), id: "third", model: "other" }) + DONE },
	{ id: "same-model-not-recorded", sse: ev({ ...chunk({ content: "a" }, "stop"), model: "synthetic" }) + DONE },
	{ id: "no-choices-and-non-objects", sse: "data: null\n\ndata: 1\n\n" + ev({ id: "x", choices: [] }) + ev({ id: "y" }) + text("a", "stop") + DONE },
	{ id: "after-done-ignored", sse: text("a", "stop") + DONE + text("ignored") },
	{ id: "thread-event-ignored", sse: ev({ choices: [{ index: 0, delta: { content: "hidden" } }] }, "thread.message") + text("a", "stop") + DONE },
	{ id: "in-stream-error-object", sse: text("a") + ev({ error: { message: "rate limited", code: "rate_limit", type: "requests" } }) },
	{ id: "in-stream-error-event", sse: text("a") + ev({ error: { code: 500 }, message: "m" }, "error") },
	{ id: "in-stream-error-raw-metadata", sse: ev({ error: { message: "upstream", metadata: { raw: "detail" } } }) },
	{ id: "crlf-and-comments", sse: `: ping\r\n\r\n${text("a").replaceAll("\n", "\r\n")}${stop()}${DONE}` },
	{ id: "multi-line-data", sse: 'data: {"id":"x",\ndata: "choices":[{"index":0,"delta":{"content":"m"},"finish_reason":"stop"}]}\n\n' + DONE },
	{ id: "second-choice-ignored", sse: ev({ id: "x", choices: [{ index: 0, delta: { content: "one" }, finish_reason: "stop" }, { index: 1, delta: { content: "two" } }] }) + DONE },
	{ id: "utf8-split", pieces: at(text("한🌍é", "stop") + DONE, "🌍", 2) },
	{ id: "transport-error-mid-tool", pieces: [utf8(calls(tc(0, "c1", "a", '{"x":')))], end: { kind: "error", message: "socket closed" } },
	{ id: "abort-mid-text", pieces: [utf8(text("par"))], end: { kind: "abort", message: "socket closed" } },
	{ id: "abort-after-clean-body", pieces: [utf8(text("all", "stop") + DONE)], end: { kind: "abort" } },
];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const strip = (value: Json): Json => {
	if (Array.isArray(value)) return value.map(strip);
	if (value && typeof value === "object") {
		const out: { [key: string]: Json } = {};
		for (const [k, v] of Object.entries(value)) {
			if (k === "partial" || k === "timestamp" || k === "cost") continue;
			out[k] = strip(v);
		}
		return out;
	}
	return value;
};

const body = (pieces: number[][], end: End | undefined, abort: AbortController) => {
	let next = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (next < pieces.length) return controller.enqueue(new Uint8Array(pieces[next++]));
			if (!end) return controller.close();
			if (end.kind === "abort") abort.abort();
			if (end.message === undefined) return controller.close();
			controller.error(new Error(end.message));
		},
	});
};

const original = globalThis.fetch;
try {
	const cases = [];
	for (const s of scenarios) {
		const model: Model<"openai-completions"> = {
			id: "synthetic",
			name: "Synthetic",
			api: "openai-completions",
			provider: s.provider ?? "synthetic",
			baseUrl: s.baseUrl ?? "https://synthetic.invalid/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 64,
		};
		const abort = new AbortController();
		let called = false;
		globalThis.fetch = async (_url, init) => {
			if (called) throw new Error("unexpected retry");
			called = true;
			if (new Headers(init?.headers).get("authorization") !== "Bearer faux-key") throw new Error("non-synthetic credentials refused");
			const wire = "sse" in s ? s.sse : body(s.pieces, s.end, abort);
			return new Response(wire, { headers: { "content-type": "text/event-stream" } });
		};
		const stream = streamOpenAICompletions(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: "faux-key", maxTokens: 64, maxRetries: 0, signal: abort.signal });
		const events = [];
		for await (const event of stream) events.push(strip(JSON.parse(JSON.stringify(event)) as Json));
		if (!called) throw new Error(`no request: ${s.id}`);
		const wire = "sse" in s ? { sse: s.sse } : { pieces: s.pieces, end: s.end ?? null };
		cases.push({ id: s.id, input: { provider: model.provider, model: model.id, baseUrl: model.baseUrl, ...wire }, events });
	}
	const source = Object.fromEntries(
		[
			"scripts/fixtures/openai-completions-stream-recorder.ts",
			"packages/ai/src/providers/openai-completions.ts",
			"packages/ai/src/providers/openai-completions-usage.ts",
			"packages/ai/src/providers/provider-stop-reasons.ts",
			"packages/ai/src/utils/json-parse.ts",
			"node_modules/openai/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	console.log(JSON.stringify({ schema: "omk.openai-completions-stream.v1", source, cases }));
} finally {
	globalThis.fetch = original;
}
