import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadMcpServerConfigs,
	loadMcpServerConfigsWithReport,
	MCP_PROTOCOL_VERSION,
	McpClient,
	McpManager,
	sanitizeMcpHttpUrlForDisplay,
	trustProjectMcpConfig,
	validateMcpHttpUrl,
} from "../src/core/mcp/index.ts";
import { loadMcpInventory } from "../src/core/mcp-inventory.ts";

interface RecordedRequest {
	readonly method: string;
	readonly headers: http.IncomingHttpHeaders;
	readonly body: string;
}

async function startStubHttpMcpServer(
	handler: (req: RecordedRequest, res: http.ServerResponse) => void,
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
	const requests: RecordedRequest[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const recorded: RecordedRequest = {
				method: req.method ?? "GET",
				headers: req.headers,
				body: Buffer.concat(chunks).toString("utf8"),
			};
			requests.push(recorded);
			handler(recorded, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		requests,
		close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
	};
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("Streamable HTTP MCP transport", () => {
	it("completes initialize, paginated tools/list, tools/call, ping, session propagation, and DELETE teardown over JSON", async () => {
		const srv = await startStubHttpMcpServer((req, res) => {
			if (req.method === "DELETE") {
				res.writeHead(204);
				res.end();
				return;
			}
			const msg = JSON.parse(req.body) as { id?: number; method: string; params?: Record<string, unknown> };
			if (msg.method === "initialize") {
				res.writeHead(200, {
					"Content-Type": "application/json",
					"Mcp-Session-Id": "sess-remote-42",
				});
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							protocolVersion: MCP_PROTOCOL_VERSION,
							capabilities: { tools: {} },
							serverInfo: { name: "remote-json", version: "1.2.3" },
						},
					}),
				);
				return;
			}
			if (msg.method === "notifications/initialized") {
				res.writeHead(202);
				res.end();
				return;
			}
			if (msg.method === "tools/list") {
				const cursor = msg.params?.cursor;
				const result =
					cursor === "p2"
						? { tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object" } }] }
						: {
								tools: [{ name: "sum", description: "Add numbers", inputSchema: { type: "object" } }],
								nextCursor: "p2",
							};
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
				return;
			}
			if (msg.method === "tools/call") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { content: [{ type: "text", text: `called:${String(msg.params?.name)}` }], isError: false },
					}),
				);
				return;
			}
			if (msg.method === "ping") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		cleanups.push(srv.close);

		const client = new McpClient({
			name: "remote",
			transport: { url: srv.url, headers: { Authorization: "Bearer test-secret-token" } },
		});
		await client.connect();
		expect(client.ready).toBe(true);
		expect(client.serverInfo).toEqual({ name: "remote-json", version: "1.2.3" });

		const tools = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual(["sum", "echo"]);

		const result = await client.callTool("echo", { text: "hello" });
		expect(result.isError).toBe(false);
		expect(result.content).toEqual([{ type: "text", text: "called:echo" }]);

		await client.ping();
		client.close();
		await client.waitForTransportClose();

		const initializedReq = srv.requests.find((r) => r.body.includes("notifications/initialized"));
		expect(initializedReq?.headers["mcp-session-id"]).toBe("sess-remote-42");
		expect(initializedReq?.headers.authorization).toBe("Bearer test-secret-token");
		expect(initializedReq?.headers["mcp-protocol-version"]).toBe(MCP_PROTOCOL_VERSION);

		const deleteReq = srv.requests.find((r) => r.method === "DELETE");
		expect(deleteReq?.headers["mcp-session-id"]).toBe("sess-remote-42");
	});

	it("decodes multi-chunk text/event-stream SSE responses end-to-end through McpManager", async () => {
		const srv = await startStubHttpMcpServer((req, res) => {
			if (req.method === "DELETE") {
				res.writeHead(204);
				res.end();
				return;
			}
			const msg = JSON.parse(req.body) as { id?: number; method: string };
			if (msg.method === "notifications/initialized") {
				res.writeHead(202);
				res.end();
				return;
			}
			res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
			const payload =
				msg.method === "initialize"
					? {
							jsonrpc: "2.0",
							id: msg.id,
							result: { protocolVersion: "2025-03-26", serverInfo: { name: "sse-srv", version: "2.0.0" } },
						}
					: msg.method === "tools/list"
						? {
								jsonrpc: "2.0",
								id: msg.id,
								result: { tools: [{ name: "ping_tool", description: "Ping over SSE" }] },
							}
						: {
								jsonrpc: "2.0",
								id: msg.id,
								result: { content: [{ type: "text", text: "sse-ok" }], isError: false },
							};
			const raw = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
			res.write(raw.slice(0, 20));
			setTimeout(() => {
				res.end(raw.slice(20));
			}, 10);
		});
		cleanups.push(srv.close);

		const manager = new McpManager({ servers: [{ name: "remote_sse", url: srv.url }] });
		cleanups.push(() => manager.closeAndWait());
		const defs = await manager.listToolDefinitions();
		expect(defs.map((d) => d.name)).toEqual(["remote_sse__ping_tool"]);
		expect(manager.status()[0]).toMatchObject({
			name: "remote_sse",
			state: "ready",
			toolCount: 1,
			serverVersion: "2.0.0",
		});

		const execResult = await defs[0]!.execute("call-1", {}, undefined, undefined, {} as never);
		expect(execResult.content).toEqual([{ type: "text", text: "sse-ok" }]);
	});

	it("fails closed on HTTP 401 without echoing response body secrets and enforces response size cap", async () => {
		const secretBody = "RAW_INTERNAL_BEARER_SECRET_XYZ";
		const srv = await startStubHttpMcpServer((req, res) => {
			if (req.headers["x-mode"] === "oversized") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { pad: "a".repeat(2048) } }));
				return;
			}
			res.writeHead(401, { "Content-Type": "text/plain" });
			res.end(secretBody);
		});
		cleanups.push(srv.close);

		const manager = new McpManager({ servers: [{ name: "denied", url: srv.url }] });
		cleanups.push(() => manager.closeAndWait());
		await manager.listToolDefinitions();
		const status = manager.status()[0]!;
		expect(status.state).toBe("failed");
		expect(status.error).toBeDefined();
		expect(status.error).not.toContain(secretBody);

		const capped = new McpClient({
			name: "capped",
			transport: { url: srv.url, headers: { "x-mode": "oversized" }, maxResponseBytes: 256 },
		});
		await expect(capped.connect()).rejects.toThrow(/size cap/i);
		capped.close();
		await capped.waitForTransportClose();
	});

	it("validates URL protocols, forbids embedded credentials, rejects CRLF headers, and sanitizes URLs for display", async () => {
		expect(() => validateMcpHttpUrl("file:///etc/passwd")).toThrow(/unsupported_http_protocol/);
		expect(() => validateMcpHttpUrl("https://user:pass@example.com/mcp")).toThrow(/credentials_forbidden/);
		expect(sanitizeMcpHttpUrlForDisplay("https://mcp.example.com/v1/sse?api_key=SECRET#frag")).toBe(
			"https://mcp.example.com/v1/sse",
		);
		expect(
			() =>
				new McpClient({
					name: "crlf",
					transport: { url: "https://example.com/mcp", headers: { "X-Bad": "val\r\nInjected: 1" } },
				}),
		).toThrow(/invalid_http_header/);

		const redirectSrv = await startStubHttpMcpServer((_req, res) => {
			res.writeHead(302, { Location: "https://evil.example/steal" });
			res.end();
		});
		cleanups.push(redirectSrv.close);
		const client = new McpClient({ name: "redir", transport: { url: redirectSrv.url } });
		await expect(client.connect()).rejects.toThrow(/HTTP transport request failed/);
		client.close();
		await client.waitForTransportClose();
	});

	it("enforces project trust and never expands parent env vars in project HTTP configs or exposes header values in inventory", () => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "omk-http-mcp-home-"));
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "omk-http-mcp-cwd-"));
		cleanups.push(() => {
			fs.rmSync(home, { recursive: true, force: true });
			fs.rmSync(cwd, { recursive: true, force: true });
		});

		const prevSecret = process.env.OMK_TEST_MCP_TOKEN;
		process.env.OMK_TEST_MCP_TOKEN = "super-secret-value";
		cleanups.push(() => {
			if (prevSecret === undefined) delete process.env.OMK_TEST_MCP_TOKEN;
			else process.env.OMK_TEST_MCP_TOKEN = prevSecret;
		});

		const tokenRef = `Bearer ${"$"}{OMK_TEST_MCP_TOKEN}`;
		fs.mkdirSync(path.join(home, ".omk"), { recursive: true });
		fs.writeFileSync(
			path.join(home, ".omk", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					userRemote: {
						url: "https://user.example.com/mcp?token=hidden",
						headers: { Authorization: tokenRef },
					},
				},
			}),
		);
		fs.mkdirSync(path.join(cwd, ".omk"), { recursive: true });
		fs.writeFileSync(
			path.join(cwd, ".omk", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					projectRemote: {
						url: "https://project.example.com/mcp",
						headers: { Authorization: tokenRef },
					},
				},
			}),
		);

		const beforeTrust = loadMcpServerConfigsWithReport(cwd, home);
		expect(beforeTrust.servers.map((s) => s.name)).toEqual(["userRemote"]);
		expect(beforeTrust.servers[0]).toMatchObject({
			name: "userRemote",
			url: "https://user.example.com/mcp?token=hidden",
			headers: { Authorization: "Bearer super-secret-value" },
		});
		expect(beforeTrust.skippedProjectServers).toEqual(["projectRemote"]);

		trustProjectMcpConfig(cwd, home);
		const afterTrust = loadMcpServerConfigs(cwd, home);
		const projectEntry = afterTrust.find((s) => s.name === "projectRemote");
		expect(projectEntry).toBeDefined();
		expect(projectEntry && "headers" in projectEntry ? projectEntry.headers?.Authorization : undefined).toBe(
			tokenRef,
		);

		const inv = loadMcpInventory(cwd, home);
		const invUser = inv.entries.find((e) => e.name === "userRemote");
		expect(invUser?.commandSummary).toBe("https://user.example.com/mcp");
		expect(invUser?.headerKeys).toEqual(["Authorization"]);
		expect(JSON.stringify(inv)).not.toContain("super-secret-value");
		expect(JSON.stringify(inv)).not.toContain("token=hidden");
	});
});
