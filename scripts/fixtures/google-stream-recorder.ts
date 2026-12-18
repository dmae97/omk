import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { streamGoogle } from "../../packages/ai/src/providers/google.ts";
import type { Model } from "../../packages/ai/src/types.ts";

// Each scenario is the raw SSE body Google returns (a string, or byte pieces that may split
// UTF-8 sequences and end in a transport error or abort); the oracle is the event list
// streamGoogle produces from it. `partial`, `timestamp` and `usage.cost` are dropped:
// partial aliases the final message, the clock is not part of the parser, and cost is the shared
// pricing table, not Google parsing.
// "abort" without a message cancels and then closes the body cleanly.
type End = { kind: "error"; message: string } | { kind: "abort"; message?: string };
type Scenario = { id: string; sse: string } | { id: string; pieces: number[][]; end?: End };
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

const utf8 = (text: string) => [...new TextEncoder().encode(text)];
const bytes = (...parts: (string | number[])[]) => parts.flatMap((p) => (typeof p === "string" ? utf8(p) : p));
// One text part whose string literal may carry raw (possibly invalid) UTF-8 bytes.
const rawText = (raw: (string | number[])[], finish = true) =>
	bytes('data: {"candidates":[{"content":{"parts":[{"text":"', ...raw, `"}]}${finish ? ',"finishReason":"STOP"' : ""}}]}\n\n`);
// Splits a body right after the `offset`-th byte of the first occurrence of `byte`.
const cut = (body: number[], byte: number, offset: number) => {
	const at = body.indexOf(byte) + offset;
	return [body.slice(0, at), body.slice(at)];
};
const closed = (kind: End["kind"]): End => ({ kind, message: "socket closed" });
const cancelled: End = { kind: "abort" };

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
	{ id: "utf8-split-inside-emoji", pieces: cut(rawText(["한🌍é"]), 0xf0, 2) },
	{ id: "invalid-byte-replaced", pieces: [rawText(["a", [0xff], "b"])] },
	{ id: "overlong-and-surrogate", pieces: [rawText(["x", [0xc0, 0x80], "y", [0xed, 0xa0, 0x80], "z"])] },
	{ id: "truncated-then-ascii-across-pieces", pieces: cut(rawText(["a", [0xe2, 0x82], "b"]), 0xe2, 2) },
	{ id: "truncated-tail-dropped", pieces: [rawText(["ok"]), [0xe2, 0x82]] },
	{ id: "transport-error-mid-text", pieces: [rawText(["par"], false)], end: closed("error") },
	{ id: "abort-mid-thinking", pieces: [bytes(ev(cand([{ text: "plan", thought: true }])))], end: closed("abort") },
	{ id: "transport-error-after-tool-call", pieces: [bytes(ev(cand([call("c1", "read", { a: 1 })])))], end: closed("error") },
	{ id: "transport-error-after-stop", pieces: [rawText(["done"])], end: closed("error") },
	{ id: "abort-before-any-byte", pieces: [], end: closed("abort") },
	{ id: "abort-after-clean-body", pieces: [rawText(["full"])], end: cancelled },
	{ id: "abort-after-safety-stop", pieces: [bytes(ev(cand([{ text: "no" }], "SAFETY")))], end: cancelled },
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

// Serves the pieces one read at a time, then closes, errors, or aborts and errors.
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
		const abort = new AbortController();
		const headers = { "content-type": "text/event-stream" };
		let called = false;
		globalThis.fetch = async (_url, init) => {
			if (called) throw new Error("unexpected retry");
			called = true;
			if (new Headers(init?.headers).get("x-goog-api-key") !== "faux-key") throw new Error("non-synthetic credentials refused");
			return new Response("sse" in s ? s.sse : body(s.pieces, s.end, abort), { headers });
		};
		const stream = streamGoogle(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: "faux-key", maxTokens: 64, signal: abort.signal });
		const events = [];
		for await (const event of stream) events.push(strip(JSON.parse(JSON.stringify(event)) as Json));
		if (!called) throw new Error(`no request: ${s.id}`);
		const wire = "sse" in s ? { sse: s.sse } : { pieces: s.pieces, end: s.end ?? null };
		cases.push({ id: s.id, input: { provider: model.provider, model: model.id, ...wire }, events });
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
