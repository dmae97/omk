import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local Messages API that enforces the documented prefix check on returned thinking blocks:
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
 *
 * A signature records what came before the block and the thinking block it was produced after. A
 * request fails with 400 when either differs. The check here is written from the documentation and
 * shares nothing with the code under test.
 */

interface WireBlock {
	readonly type: string;
	readonly signature?: string;
	readonly [key: string]: unknown;
}

interface WireMessage {
	readonly role: string;
	readonly content: string | readonly WireBlock[];
}

export interface WireBody {
	readonly system?: unknown;
	readonly tools?: unknown;
	readonly messages: readonly WireMessage[];
}

export interface ScriptedReply {
	readonly thinking?: string;
	readonly text?: string;
	readonly toolUse?: { readonly name: string; readonly input: Record<string, unknown> };
}

export interface ServedRequest {
	readonly body: WireBody;
	/** `messages.N.content.M` of the block that failed the check, or undefined when the request was served. */
	readonly rejectedAt?: string;
}

interface SignatureRecord {
	readonly id: number;
	readonly prefix: string;
	readonly previous: number | null;
}

function withoutCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutCacheControl);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "cache_control")
			.map(([key, inner]) => [key, withoutCacheControl(inner)]),
	);
}

class Prefix {
	private text: string;

	constructor(body: WireBody) {
		this.text = JSON.stringify(withoutCacheControl([body.system ?? null, body.tools ?? null]));
	}

	add(part: unknown): void {
		this.text += `\n${JSON.stringify(withoutCacheControl(part))}`;
	}

	digest(): string {
		return createHash("sha256").update(this.text).digest("hex");
	}
}

function decode(signature: string): SignatureRecord {
	return JSON.parse(Buffer.from(signature, "base64").toString("utf8")) as SignatureRecord;
}

/** The thinking texts a request carries, in order. */
export function thinkingIn(body: WireBody): string[] {
	return body.messages.flatMap((message) =>
		typeof message.content === "string"
			? []
			: message.content.filter((block) => block.type === "thinking").map((block) => String(block.thinking)),
	);
}

export interface PrefixCheckingServerOptions {
	/** One per main-turn request. A request without tools is a summary call and gets a fixed summary instead. */
	readonly replies: readonly ScriptedReply[];
	/** Rewrites the message of a 400, as a gateway in front of the API may. */
	readonly describeRejection?: (message: string) => string;
}

export class PrefixCheckingAnthropicServer {
	readonly requests: ServedRequest[] = [];
	private readonly replies: ScriptedReply[];
	private readonly describeRejection: (message: string) => string;
	private readonly server = createServer((request, response) => void this.serve(request, response));
	private nextId = 1;

	private constructor(options: PrefixCheckingServerOptions) {
		this.replies = [...options.replies];
		this.describeRejection = options.describeRejection ?? ((message) => message);
	}

	static async start(options: PrefixCheckingServerOptions): Promise<PrefixCheckingAnthropicServer> {
		const started = new PrefixCheckingAnthropicServer(options);
		await new Promise<void>((resolve) => started.server.listen(0, "127.0.0.1", resolve));
		return started;
	}

	get baseUrl(): string {
		return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	get rejections(): string[] {
		return this.requests.flatMap((request) => (request.rejectedAt === undefined ? [] : [request.rejectedAt]));
	}

	get served(): WireBody[] {
		return this.requests.filter((request) => request.rejectedAt === undefined).map((request) => request.body);
	}

	async close(): Promise<void> {
		this.server.closeAllConnections();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}

	private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as WireBody;

		const prefix = new Prefix(body);
		let previous: number | null = null;
		for (const [messageIndex, message] of body.messages.entries()) {
			prefix.add(message.role);
			if (typeof message.content === "string") {
				prefix.add(message.content);
				continue;
			}
			for (const [blockIndex, block] of message.content.entries()) {
				if (block.type !== "thinking") {
					prefix.add(block);
					continue;
				}
				const record = decode(block.signature ?? "");
				if (record.prefix !== prefix.digest() || (previous !== null && record.previous !== previous)) {
					this.reject(response, body, `messages.${messageIndex}.content.${blockIndex}`);
					return;
				}
				previous = record.id;
			}
		}
		this.requests.push({ body });
		prefix.add("assistant");
		const scripted =
			body.tools === undefined ? { text: "## Goal\nsummary" } : (this.replies.shift() ?? { text: "unscripted" });
		this.reply(response, scripted, prefix, previous);
	}

	private reject(response: ServerResponse, body: WireBody, path: string): void {
		this.requests.push({ body, rejectedAt: path });
		const message = this.describeRejection(
			`${path}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block".`,
		);
		response.writeHead(400, { "content-type": "application/json" });
		response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }));
	}

	private reply(response: ServerResponse, scripted: ScriptedReply, prefix: Prefix, previous: number | null): void {
		const send = (event: Record<string, unknown> & { type: string }): void => {
			response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		};
		response.writeHead(200, { "content-type": "text/event-stream" });
		send({
			type: "message_start",
			message: {
				id: `msg_${this.nextId}`,
				type: "message",
				role: "assistant",
				model: "claude-opus-5-6",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 1 },
			},
		});
		let index = 0;
		const block = (start: unknown, deltas: readonly unknown[]): void => {
			send({ type: "content_block_start", index, content_block: start });
			for (const delta of deltas) send({ type: "content_block_delta", index, delta });
			send({ type: "content_block_stop", index });
			index += 1;
		};
		if (scripted.thinking !== undefined) {
			const record: SignatureRecord = { id: this.nextId, prefix: prefix.digest(), previous };
			block({ type: "thinking", thinking: "", signature: "" }, [
				{ type: "thinking_delta", thinking: scripted.thinking },
				{ type: "signature_delta", signature: Buffer.from(JSON.stringify(record)).toString("base64") },
			]);
		}
		if (scripted.text !== undefined) {
			block({ type: "text", text: "" }, [{ type: "text_delta", text: scripted.text }]);
		}
		if (scripted.toolUse !== undefined) {
			block({ type: "tool_use", id: `toolu_${this.nextId}`, name: scripted.toolUse.name, input: {} }, [
				{ type: "input_json_delta", partial_json: JSON.stringify(scripted.toolUse.input) },
			]);
		}
		this.nextId += 1;
		send({
			type: "message_delta",
			delta: { stop_reason: scripted.toolUse === undefined ? "end_turn" : "tool_use", stop_sequence: null },
			usage: { output_tokens: 5 },
		});
		send({ type: "message_stop" });
		response.end();
	}
}
