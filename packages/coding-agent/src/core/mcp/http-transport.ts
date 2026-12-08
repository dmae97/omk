/**
 * Streamable HTTP transport for remote MCP servers (`url` entries in `mcp.json`).
 *
 * Sibling to `stdio-transport.ts`: speaks JSON-RPC 2.0 over HTTP POST with
 * `application/json` and `text/event-stream` responses, tracks `Mcp-Session-Id`,
 * enforces response byte ceilings, refuses redirects and embedded credentials,
 * and never echoes raw response bodies into errors.
 */

import {
	DEFAULT_MAX_HTTP_RESPONSE_BYTES,
	HTTP_CONTROL_CHAR_RE,
	readBoundedHttpText,
	readHttpSseEvents,
	validateMcpHttpHeaders,
	validateMcpHttpUrl,
} from "./http-framing.ts";
import { MCP_PROTOCOL_VERSION } from "./initialize-contract.ts";
import {
	isJsonRpcNotification,
	isJsonRpcRequest,
	isJsonRpcResponse,
	type JsonRpcId,
	type JsonRpcMessage,
} from "./protocol.ts";
import { McpStdioTransport, type StdioTransportHandlers, type StdioTransportOptions } from "./stdio-transport.ts";

export { DEFAULT_MAX_HTTP_RESPONSE_BYTES, sanitizeMcpHttpUrlForDisplay, validateMcpHttpUrl } from "./http-framing.ts";

const CLOSE_DELETE_TIMEOUT_MS = 1_000;

export interface HttpTransportOptions {
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly command?: undefined;
	readonly args?: undefined;
	readonly env?: undefined;
	readonly cwd?: undefined;
	readonly inheritEnv?: undefined;
	readonly maxResponseBytes?: number;
	readonly fetch?: typeof globalThis.fetch;
}

export interface McpTransport {
	readonly stderr: string;
	start(): void;
	send(message: JsonRpcMessage): boolean;
	close(): void;
	waitForClose(): Promise<void>;
}

export type McpTransportOptions = StdioTransportOptions | HttpTransportOptions;

export function isHttpTransportOptions(options: McpTransportOptions): options is HttpTransportOptions {
	return "url" in options && typeof options.url === "string";
}

function extractRequestId(message: JsonRpcMessage): JsonRpcId | undefined {
	return "id" in message && "method" in message ? message.id : undefined;
}

function isJsonRpcMessage(value: unknown): value is JsonRpcMessage {
	return isJsonRpcResponse(value) || isJsonRpcNotification(value) || isJsonRpcRequest(value);
}

export class McpHttpTransport implements McpTransport {
	private readonly url: string;
	private readonly baseHeaders: Readonly<Record<string, string>>;
	private readonly maxResponseBytes: number;
	private readonly fetchFn: typeof globalThis.fetch;
	private readonly handlers: StdioTransportHandlers;
	private readonly inFlight = new Set<Promise<void>>();
	private readonly closedPromise: Promise<void>;
	private resolveClosed: (() => void) | undefined;
	private abortController: AbortController | undefined;
	private sessionId: string | undefined;
	private protocolVersion = MCP_PROTOCOL_VERSION;
	private started = false;
	private closing = false;
	private exited = false;

	constructor(options: HttpTransportOptions, handlers: StdioTransportHandlers) {
		this.url = validateMcpHttpUrl(options.url).toString();
		this.baseHeaders = validateMcpHttpHeaders(options.headers);
		const cap = options.maxResponseBytes ?? DEFAULT_MAX_HTTP_RESPONSE_BYTES;
		if (!Number.isSafeInteger(cap) || cap <= 0) throw new RangeError("mcp.invalid_http_response_cap");
		this.maxResponseBytes = cap;
		this.fetchFn = options.fetch ?? globalThis.fetch;
		this.handlers = handlers;
		this.closedPromise = new Promise<void>((resolve) => {
			this.resolveClosed = resolve;
		});
	}

	get stderr(): string {
		return "";
	}

	start(): void {
		if (this.started || this.closing || this.exited) throw new Error("MCP HTTP transport already started or closed");
		this.started = true;
		this.abortController = new AbortController();
	}

	send(message: JsonRpcMessage): boolean {
		if (!this.started || this.closing || this.exited || !this.abortController) return false;
		const body = JSON.stringify(message);
		const task = this.dispatch(message, body).finally(() => {
			this.inFlight.delete(task);
			if (this.closing && this.inFlight.size === 0) this.settleExit();
		});
		this.inFlight.add(task);
		return true;
	}

	close(): void {
		if (this.closing) return;
		this.closing = true;
		const sessionId = this.sessionId;
		this.sessionId = undefined;
		this.abortController?.abort();
		if (sessionId) {
			const cleanup = this.sendDeleteSession(sessionId).finally(() => {
				this.inFlight.delete(cleanup);
				if (this.inFlight.size === 0) this.settleExit();
			});
			this.inFlight.add(cleanup);
		}
		if (this.inFlight.size === 0) this.settleExit();
	}

	waitForClose(): Promise<void> {
		return this.closedPromise;
	}

	private buildHeaders(includeContentType: boolean, sessionId = this.sessionId): Record<string, string> {
		const headers: Record<string, string> = { ...this.baseHeaders };
		if (includeContentType) headers["Content-Type"] = "application/json";
		headers.Accept = "application/json, text/event-stream";
		headers["MCP-Protocol-Version"] = this.protocolVersion;
		if (sessionId) headers["Mcp-Session-Id"] = sessionId;
		return headers;
	}

	private emitSyntheticError(id: JsonRpcId, code: number, message: string): void {
		if (this.closing || this.exited) return;
		this.handlers.onMessage({ jsonrpc: "2.0", id, error: { code, message } });
	}

	private deliverPayload(payload: string, expectedId: JsonRpcId | undefined, isInitialize: boolean): boolean {
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			this.handlers.onDecodeError?.("MCP HTTP body is not valid JSON");
			return false;
		}
		const items = Array.isArray(parsed) ? parsed : [parsed];
		let matched = false;
		for (const item of items) {
			if (!isJsonRpcMessage(item)) {
				this.handlers.onDecodeError?.("MCP HTTP payload is not a JSON-RPC 2.0 message");
				continue;
			}
			if (isInitialize && isJsonRpcResponse(item) && item.result && typeof item.result === "object") {
				const version = (item.result as Record<string, unknown>).protocolVersion;
				if (typeof version === "string" && version.length > 0) this.protocolVersion = version;
			}
			if (expectedId !== undefined && isJsonRpcResponse(item) && item.id === expectedId) matched = true;
			this.handlers.onMessage(item);
		}
		return matched;
	}

	private async dispatch(message: JsonRpcMessage, body: string): Promise<void> {
		const requestId = extractRequestId(message);
		const isInitialize = "method" in message && message.method === "initialize";
		try {
			const response = await this.fetchFn(this.url, {
				method: "POST",
				headers: this.buildHeaders(true),
				body,
				redirect: "error",
				signal: this.abortController?.signal,
			});
			const sid = response.headers.get("mcp-session-id")?.trim();
			if (sid && !HTTP_CONTROL_CHAR_RE.test(sid)) this.sessionId = sid;
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				if (response.status === 404 && this.sessionId) this.sessionId = undefined;
				if (requestId !== undefined) this.emitSyntheticError(requestId, -32000, `HTTP ${response.status}`);
				return;
			}
			if (response.status === 202 || response.status === 204) {
				await response.body?.cancel().catch(() => {});
				if (requestId !== undefined)
					this.emitSyntheticError(requestId, -32002, `HTTP ${response.status} without JSON-RPC response`);
				return;
			}
			const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
			let answered = false;
			if (contentType.includes("text/event-stream")) {
				await readHttpSseEvents(response, this.maxResponseBytes, (payload) => {
					if (this.deliverPayload(payload, requestId, isInitialize)) answered = true;
				});
			} else {
				const text = (await readBoundedHttpText(response, this.maxResponseBytes)).trim();
				if (text.length > 0) answered = this.deliverPayload(text, requestId, isInitialize);
			}
			if (requestId !== undefined && !answered) {
				this.emitSyntheticError(requestId, -32002, "HTTP response ended without matching JSON-RPC result");
			}
		} catch (error) {
			if (this.closing || this.exited) return;
			if (error instanceof RangeError) {
				this.handlers.onDecodeError?.(error.message);
				if (requestId !== undefined) this.emitSyntheticError(requestId, -32002, "HTTP response exceeded size cap");
				return;
			}
			if (requestId !== undefined) this.emitSyntheticError(requestId, -32001, "HTTP transport request failed");
		}
	}

	private async sendDeleteSession(sessionId: string): Promise<void> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), CLOSE_DELETE_TIMEOUT_MS);
		timer.unref?.();
		try {
			const response = await this.fetchFn(this.url, {
				method: "DELETE",
				headers: this.buildHeaders(false, sessionId),
				redirect: "error",
				signal: controller.signal,
			});
			await response.body?.cancel().catch(() => {});
		} catch {
			// Best-effort remote session teardown.
		} finally {
			clearTimeout(timer);
		}
	}

	private settleExit(): void {
		if (this.exited) return;
		this.exited = true;
		this.resolveClosed?.();
		this.handlers.onExit({ code: 0, signal: null });
	}
}

export function createMcpTransport(options: McpTransportOptions, handlers: StdioTransportHandlers): McpTransport {
	return isHttpTransportOptions(options)
		? new McpHttpTransport(options, handlers)
		: new McpStdioTransport(options, handlers);
}
