import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { streamGoogle } from "../../packages/ai/src/providers/google.ts";
import type { Model } from "../../packages/ai/src/types.ts";

// Each scenario is the raw SSE body Google returns; the oracle is the event list and final
// message streamGoogle produces from it. `partial`, `timestamp` and `usage.cost` are dropped:
// partial aliases the final message, the clock is not part of the parser, and cost is the shared
// pricing table, not Google parsing.
type Scenario = { id: string; sse: string };
const ev = (chunk: unknown, sep = "\n\n") => `data: ${JSON.stringify(chunk)}${sep}`;
const cand = (parts: unknown[] | undefined, finishReason?: string) => ({
	candidates: [{ content: parts && { role: "model", parts }, ...(finishReason && { finishReason }), index: 0 }],
});
const usage = (u: Record<string, unknown>) => ({ usageMetadata: u });
const SIG = "c2lnbmF0dXJl";
const call = (id: string | undefined, name: string, args?: unknown, sig?: string) => ({
	functionCall: { ...(id && { id }), name, ...(args !== undefined && { args }) },
	...(sig && { thoughtSignature: sig }),
});

const scenarios: Scenario[] = [
	{ id: "text-one-chunk", sse: ev({ ...cand([{ text: "hello" }], "STOP"), responseId: "r1" }) },
	{ id: "text-many-chunks", sse: ev(cand([{ text: "he" }])) + ev(cand([{ text: "llo" }])) + ev(cand([], "STOP")) },
	{ id: "first-response-id-kept", sse: ev({ ...cand([{ text: "a" }]), responseId: "" }) + ev({ ...cand([{ text: "b" }], "STOP"), responseId: "r2" }) + ev({ responseId: "r3" }) },
	{ id: "empty-text-opens-block", sse: ev(cand([{ text: "" }], "STOP")) },
	{ id: "thinking-then-text", sse: ev(cand([{ text: "plan", thought: true, thoughtSignature: SIG }])) + ev(cand([{ text: "answer" }], "STOP")) },
	{ id: "thinking-signature-retained", sse: ev(cand([{ text: "a", thought: true, thoughtSignature: SIG }])) + ev(cand([{ text: "b", thought: true, thoughtSignature: "" }])) + ev(cand([{ text: "c", thought: true }], "STOP")) },
	{ id: "text-signature-latest", sse: ev(cand([{ text: "a", thoughtSignature: "QUFBQQ==" }, { text: "b", thoughtSignature: SIG }], "STOP")) },
	{ id: "thought-false-is-text", sse: ev(cand([{ text: "x", thought: false }, { text: "y", thought: true }, { text: "z" }], "STOP")) },
	{ id: "signature-only-part-ignored", sse: ev(cand([{ thoughtSignature: SIG }, { text: "t" }], "STOP")) },
	{ id: "tool-call", sse: ev(cand([call("c1", "read", { path: "a.txt", n: 1.0, deep: { b: [1, 2] } }, SIG)], "STOP")) },
	{ id: "text-then-tool-calls", sse: ev(cand([{ text: "let me" }, call("c1", "read", { a: 1 }), call("c2", "write", {})], "STOP")) },
	{ id: "tool-call-no-args", sse: ev(cand([call("c1", "ping")], "STOP")) },
	{ id: "tool-call-empty-name", sse: ev(cand([call("c1", "", { a: "é\u2028" })], "STOP")) },
	{ id: "thinking-then-tool-call", sse: ev(cand([{ text: "p", thought: true }, call("c1", "read", { b: 2, a: 1 })], "STOP")) },
	{ id: "tool-call-then-text", sse: ev(cand([call("c1", "read", {}), { text: "after" }], "STOP")) },
	{ id: "max-tokens", sse: ev(cand([{ text: "cut" }], "MAX_TOKENS")) },
	{ id: "tool-call-overrides-length", sse: ev(cand([call("c1", "read", {})], "MAX_TOKENS")) },
	{ id: "safety-error", sse: ev(cand([{ text: "no" }], "SAFETY")) },
	{ id: "safety-with-tool-call-is-tool-use", sse: ev(cand([call("c1", "read", {})], "SAFETY")) },
	{ id: "malformed-call-error", sse: ev(cand(undefined, "MALFORMED_FUNCTION_CALL")) },
	{ id: "unknown-finish-reason", sse: ev(cand([{ text: "a" }])) + ev(cand([{ text: "b" }], "BRAND_NEW")) + ev(cand([{ text: "c" }])) },
	{ id: "usage-full", sse: ev({ ...cand([{ text: "u" }], "STOP"), ...usage({ promptTokenCount: 100, cachedContentTokenCount: 30, candidatesTokenCount: 7, thoughtsTokenCount: 5, totalTokenCount: 142 }) }) },
	{ id: "usage-replaced-no-total", sse: ev({ ...cand([{ text: "u" }]), ...usage({ promptTokenCount: 9 }) }) + ev({ ...cand([], "STOP"), ...usage({ promptTokenCount: 10, cachedContentTokenCount: 20, candidatesTokenCount: 3 }) }) },
	{ id: "usage-negative-and-float", sse: ev({ ...cand([{ text: "u" }], "STOP"), ...usage({ promptTokenCount: -4, candidatesTokenCount: 2.5, totalTokenCount: 0 }) }) },
	{ id: "usage-negative-cache", sse: ev({ ...cand([{ text: "u" }], "STOP"), ...usage({ promptTokenCount: 10, cachedContentTokenCount: -3, candidatesTokenCount: 1 }) }) },
	{ id: "tool-call-no-name", sse: ev(cand([{ functionCall: { id: "c1", args: { a: 1 } } }], "STOP")) },
	{ id: "no-candidates", sse: ev({ promptFeedback: { blockReason: "OTHER" } }) },
	{ id: "crlf-and-cr-delimiters", sse: ev(cand([{ text: "a" }]), "\r\n\r\n") + ev(cand([{ text: "b" }]), "\r\r") + ev(cand([], "STOP")) },
	{ id: "comments-and-padding", sse: `: keepalive\n\n  ${ev(cand([{ text: "a" }], "STOP"))}event: x\n\n` },
	{ id: "incomplete-tail", sse: ev(cand([{ text: "a" }])) + 'data: {"candidates"' },
	{ id: "whitespace-tail-ok", sse: `${ev(cand([{ text: "a" }], "STOP"))}  \n` },
	{ id: "second-candidate-ignored", sse: ev({ candidates: [{ content: { parts: [{ text: "one" }] }, finishReason: "STOP" }, { content: { parts: [{ text: "two" }] } }] }) },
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

const original = globalThis.fetch;
try {
	const cases = [];
	for (const s of scenarios) {
		const model: Model<"google-generative-ai"> = {
			id: "gemini-synthetic",
			name: "Synthetic",
			api: "google-generative-ai",
			provider: "synthetic",
			baseUrl: "https://synthetic.invalid/v1beta",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 64,
		};
		let called = false;
		globalThis.fetch = async (_url, init) => {
			if (called) throw new Error("unexpected retry");
			called = true;
			if (new Headers(init?.headers).get("x-goog-api-key") !== "faux-key") throw new Error("non-synthetic credentials refused");
			return new Response(s.sse, { headers: { "content-type": "text/event-stream" } });
		};
		const stream = streamGoogle(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: "faux-key", maxTokens: 64 });
		const events = [];
		for await (const event of stream) events.push(strip(JSON.parse(JSON.stringify(event)) as Json));
		if (!called) throw new Error(`no request: ${s.id}`);
		cases.push({ id: s.id, input: { provider: model.provider, model: model.id, sse: s.sse }, events });
	}
	const source = Object.fromEntries(
		[
			"scripts/fixtures/google-stream-recorder.ts",
			"packages/ai/src/providers/google.ts",
			"packages/ai/src/providers/google-shared.ts",
			"packages/ai/src/usage-share.ts",
			"node_modules/@google/genai/package.json",
		].map((p) => [p, createHash("sha256").update(readFileSync(p)).digest("hex")]),
	);
	console.log(JSON.stringify({ schema: "omk.google-stream.v1", source, cases }));
} finally {
	globalThis.fetch = original;
}
