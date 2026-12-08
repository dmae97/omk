/**
 * Pure URL, header, bounded-body, SSE, and config-parsing helpers for Streamable HTTP MCP.
 */

export interface McpHttpServerConfig {
	readonly name: string;
	readonly url: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly command?: undefined;
	readonly args?: undefined;
	readonly env?: undefined;
	readonly cwd?: undefined;
	readonly inheritEnv?: undefined;
	readonly disabled?: boolean;
	readonly requestTimeoutMs?: number;
	readonly handshakeTimeoutMs?: number;
}

export const DEFAULT_MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;
export const HTTP_CONTROL_CHAR_RE = /[\r\n\u0000]/;

export function expandEnvVars(value: string, env: NodeJS.ProcessEnv = process.env): string {
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, bare) => {
		const key = braced ?? bare;
		return env[key] ?? match;
	});
}

export function validateMcpHttpUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new RangeError("mcp.invalid_http_url");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new RangeError("mcp.unsupported_http_protocol");
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new RangeError("mcp.http_url_credentials_forbidden");
	}
	return parsed;
}

/** Origin + pathname only; query strings, fragments, and credentials are never shown. */
export function sanitizeMcpHttpUrlForDisplay(rawUrl: string): string {
	try {
		const parsed = validateMcpHttpUrl(rawUrl);
		return `${parsed.origin}${parsed.pathname}`;
	} catch {
		return "<invalid-url>";
	}
}

export function validateMcpHttpHeaders(
	headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> {
	if (!headers) return {};
	const clean: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		if (!key.trim() || HTTP_CONTROL_CHAR_RE.test(key) || HTTP_CONTROL_CHAR_RE.test(value)) {
			throw new RangeError("mcp.invalid_http_header");
		}
		clean[key] = value;
	}
	return clean;
}

export async function readBoundedHttpText(response: Response, maxBytes: number): Promise<string> {
	const body = response.body;
	if (!body) return "";
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8");
	let bytes = 0;
	let out = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) {
				await reader.cancel();
				throw new RangeError(`MCP HTTP response exceeded ${maxBytes} bytes`);
			}
			out += decoder.decode(value, { stream: true });
		}
		return out + decoder.decode();
	} finally {
		reader.releaseLock();
	}
}

export async function readHttpSseEvents(
	response: Response,
	maxBytes: number,
	onData: (payload: string) => void,
): Promise<void> {
	const body = response.body;
	if (!body) return;
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8");
	let bytes = 0;
	let buffer = "";
	let dataLines: string[] = [];
	const flushEvent = () => {
		if (dataLines.length === 0) return;
		const payload = dataLines.join("\n").trim();
		dataLines = [];
		if (payload.length > 0 && payload !== "[DONE]") onData(payload);
	};
	const processLine = (rawLine: string) => {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			flushEvent();
			return;
		}
		if (line.startsWith("data:")) {
			const rest = line.slice(5);
			dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
		}
	};
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) {
				await reader.cancel();
				throw new RangeError(`MCP HTTP stream exceeded ${maxBytes} bytes`);
			}
			buffer += decoder.decode(value, { stream: true });
			let nl = buffer.indexOf("\n");
			while (nl !== -1) {
				processLine(buffer.slice(0, nl));
				buffer = buffer.slice(nl + 1);
				nl = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) processLine(buffer);
		flushEvent();
	} finally {
		reader.releaseLock();
	}
}

/** Parse a `url`-based HTTP MCP entry; project configs never expand parent env vars. */
export function parseHttpServerConfig(
	name: string,
	raw: Record<string, unknown>,
	expandEnv: boolean,
	timeouts: { readonly handshakeTimeoutMs?: number; readonly requestTimeoutMs?: number },
): McpHttpServerConfig | undefined {
	const rawUrl = typeof raw.url === "string" ? raw.url.trim() : "";
	if (!rawUrl) return undefined;
	const resolvedUrl = expandEnv ? expandEnvVars(rawUrl) : rawUrl;
	try {
		validateMcpHttpUrl(resolvedUrl);
	} catch {
		return undefined;
	}
	let headers: Record<string, string> | undefined;
	if (raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)) {
		const parsedHeaders: Record<string, string> = {};
		for (const [key, value] of Object.entries(raw.headers as Record<string, unknown>)) {
			if (typeof value !== "string") continue;
			const resolved = expandEnv ? expandEnvVars(value) : value;
			if (!key.trim() || HTTP_CONTROL_CHAR_RE.test(key) || HTTP_CONTROL_CHAR_RE.test(resolved)) return undefined;
			parsedHeaders[key] = resolved;
		}
		if (Object.keys(parsedHeaders).length > 0) headers = parsedHeaders;
	}
	return {
		name,
		url: resolvedUrl,
		...(headers ? { headers } : {}),
		disabled: raw.disabled === true || raw.enabled === false,
		handshakeTimeoutMs: timeouts.handshakeTimeoutMs,
		...(timeouts.requestTimeoutMs !== undefined ? { requestTimeoutMs: timeouts.requestTimeoutMs } : {}),
	};
}
