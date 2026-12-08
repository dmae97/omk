import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getModel } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { trustProjectMcpConfig } from "../../src/core/mcp/config.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";

const FAKE_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fake-server.mjs");
const RECOVERY_SERVER = join(dirname(fileURLToPath(import.meta.url)), "recovery-server.mjs");

let tempDir: string;
let agentDir: string;
let fakeHome: string;
let session: AgentSession | undefined;
let realHome: string | undefined;
let realUserProfile: string | undefined;

async function newSession(): Promise<AgentSession> {
	const settingsManager = SettingsManager.create(tempDir, agentDir);
	const resourceLoader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager });
	await resourceLoader.reload();
	const created = await createAgentSession({
		cwd: tempDir,
		agentDir,
		model: getModel("anthropic", "claude-sonnet-4-5"),
		settingsManager,
		sessionManager: SessionManager.inMemory(),
		resourceLoader,
	});
	session = created.session;
	return created.session;
}

function writeMcpConfig(servers: Record<string, unknown>): void {
	mkdirSync(join(tempDir, ".omk"), { recursive: true });
	writeFileSync(join(tempDir, ".omk", "mcp.json"), JSON.stringify({ mcpServers: servers }), "utf8");
	// Project configs load only after the user trusts this exact file content.
	trustProjectMcpConfig(tempDir, fakeHome);
}

function stdioServer(mode: string): Record<string, unknown> {
	return { command: process.execPath, args: [FAKE_SERVER], env: { FAKE_MCP_MODE: mode } };
}

beforeEach(() => {
	tempDir = join(tmpdir(), `omk-mcp-session-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	agentDir = join(tempDir, "agent");
	fakeHome = join(tempDir, "home");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(fakeHome, { recursive: true });
	// Config discovery reads ~/.kimi/mcp.json and ~/.omk/mcp.json. Without this the
	// suite spawns the developer's real MCP servers.
	realHome = process.env.HOME;
	realUserProfile = process.env.USERPROFILE;
	process.env.HOME = fakeHome;
	process.env.USERPROFILE = fakeHome;
});

afterEach(async () => {
	await session?.close();
	session = undefined;
	if (realHome === undefined) delete process.env.HOME;
	else process.env.HOME = realHome;
	if (realUserProfile === undefined) delete process.env.USERPROFILE;
	else process.env.USERPROFILE = realUserProfile;
	if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
});

describe("AgentSession MCP integration", () => {
	it("registers MCP tools into the session tool registry", async () => {
		writeMcpConfig({ demo: stdioServer("ok") });
		const s = await newSession();

		expect(s.getAllTools().map((tool) => tool.name)).not.toContain("demo__echo");

		const status = await s.attachMcpServers();
		expect(status).toEqual([
			{ name: "demo", state: "ready", toolCount: 2, error: undefined, serverVersion: "9.9.9" },
		]);

		const names = s.getAllTools().map((tool) => tool.name);
		expect(names).toContain("demo__echo");
		expect(names).toContain("demo__fail");
		expect(names).toContain("bash");
	});

	it("exposes only a bounded version core from a server-controlled handshake", async () => {
		const s = await newSession();
		const status = await s.attachMcpServers({
			servers: [
				{
					name: "demo",
					command: process.execPath,
					args: [FAKE_SERVER],
					env: { FAKE_MCP_MODE: "ok", FAKE_MCP_VERSION: "v1.2.3+fixture-secret" },
					inheritEnv: false,
				},
			],
		});
		expect(status).toMatchObject([{ name: "demo", state: "ready", serverVersion: "1.2.3" }]);
		expect(s.mcpServerStatus()[0].serverVersion).toBe("1.2.3");
		expect(JSON.stringify(status)).not.toContain("fixture-secret");
	});

	it("executes a registered MCP tool through the session registry", async () => {
		writeMcpConfig({ demo: stdioServer("ok") });
		const s = await newSession();
		await s.attachMcpServers();

		const tool = s.getToolDefinition("demo__echo");
		expect(tool).toBeDefined();
		const result = await tool?.execute("call-1", { message: "wired" }, undefined, undefined, {} as never);
		expect(result?.content).toEqual([{ type: "text", text: "echo: wired" }]);
	});

	it("publishes the recovered native catalog and replaces dead tool handles", async () => {
		const s = await newSession();
		await s.attachMcpServers({
			servers: [
				{
					name: "demo",
					command: process.execPath,
					args: [RECOVERY_SERVER, join(tempDir, "generation")],
					inheritEnv: false,
				},
			],
		});
		const oldTool = s.getToolDefinition("demo__echo");
		expect(oldTool).toBeDefined();
		expect(s.getToolDefinition("demo__before")).toBeDefined();
		s.setActiveToolsByName(s.getActiveToolNames().filter((name) => name !== "demo__echo"));
		expect((await s.mcpCheckHealth())[0].state).toBe("failed");
		expect(s.getToolDefinition("demo__echo")).toBe(oldTool);
		expect((await s.mcpCheckHealth({ reconnectFailed: true }))[0].state).toBe("ready");
		const recovered = s.getToolDefinition("demo__echo");
		expect(recovered).toBeDefined();
		expect(recovered).not.toBe(oldTool);
		expect(s.getActiveToolNames()).not.toContain("demo__echo");
		expect(s.getToolDefinition("demo__before")).toBeUndefined();
		expect(s.getToolDefinition("demo__after")).toBeDefined();
		const result = await recovered?.execute("recovered", { message: "wired" }, undefined, undefined, {} as never);
		expect(result?.content).toEqual([{ type: "text", text: "2: wired" }]);
		expect(
			(await oldTool?.execute("stale", { message: "no retry" }, undefined, undefined, {} as never))?.details,
		).toMatchObject({ isError: true });
		await s.mcpCheckHealth();
		expect(s.getToolDefinition("demo__echo")).toBe(recovered);
	});

	it("keeps the session usable when a server fails to start", async () => {
		writeMcpConfig({ broken: stdioServer("crash"), demo: stdioServer("ok") });
		const s = await newSession();
		const status = await s.attachMcpServers();

		expect(status.find((entry) => entry.name === "broken")).toMatchObject({ state: "failed" });
		expect(status.find((entry) => entry.name === "demo")).toMatchObject({ state: "ready" });
		expect(s.getAllTools().map((tool) => tool.name)).toContain("demo__echo");
	});

	it("is a no-op with no configured servers", async () => {
		const s = await newSession();
		expect(await s.attachMcpServers()).toEqual([]);
		expect(s.mcpServerStatus()).toEqual([]);
		expect(s.getAllTools().map((tool) => tool.name)).toContain("bash");
	});

	it("ignores unsupported transport entries instead of failing the whole load", async () => {
		writeMcpConfig({ unsupported: { url: "ws://example.invalid/mcp" }, demo: stdioServer("ok") });
		const s = await newSession();
		const status = await s.attachMcpServers();
		expect(status.map((entry) => entry.name)).toEqual(["demo"]);
	});

	it("replaces previously attached tools instead of duplicating them", async () => {
		writeMcpConfig({ demo: stdioServer("ok") });
		const s = await newSession();
		await s.attachMcpServers();
		await s.attachMcpServers();

		const echoes = s.getAllTools().filter((tool) => tool.name === "demo__echo");
		expect(echoes).toHaveLength(1);
	});

	it("never lets an MCP tool shadow a builtin", async () => {
		const s = await newSession();
		await s.attachMcpServers({
			servers: [{ name: "bash", command: process.execPath, args: [FAKE_SERVER], env: { FAKE_MCP_MODE: "ok" } }],
		});
		// The server exposes `echo`/`fail`, so `bash__echo` is fine; the guard is that
		// the builtin `bash` tool is still the builtin.
		const bash = s.getAllTools().find((tool) => tool.name === "bash");
		expect(bash?.sourceInfo).toMatchObject({ source: "builtin" });
	});

	it("joins MCP server retirement after legacy disposal", async () => {
		writeMcpConfig({ demo: stdioServer("ok") });
		const s = await newSession();
		await s.attachMcpServers();
		expect(s.mcpServerStatus()[0]).toMatchObject({ state: "ready" });

		s.dispose();
		await s.close();
		session = undefined;
		expect(s.mcpServerStatus()).toEqual([]);
	});
});
