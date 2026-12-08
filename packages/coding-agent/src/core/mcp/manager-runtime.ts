import type { TSchema } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { detectMcpDescriptorPromptInjection, MCP_QUARANTINE_PATTERN_SIGNAL_THRESHOLD } from "../mcp-public-presets.ts";
import { McpClient, type McpClientOptions } from "./client.ts";
import type { McpHttpServerConfig } from "./http-framing.ts";
import { mcpPublicDiagnostic } from "./public-diagnostic.ts";
import { createMcpToolDefinition, type McpToolDetails } from "./tools.ts";
import { retireMcpClient } from "./transport-retirement.ts";

export type McpServerState = "idle" | "queued" | "connecting" | "ready" | "failed";

interface McpServerConfigBase {
	readonly name: string;
	/** Skip this server without removing it from configuration. */
	readonly disabled?: boolean;
	readonly requestTimeoutMs?: number;
	readonly handshakeTimeoutMs?: number;
}

export interface McpStdioServerConfig extends McpServerConfigBase {
	readonly command: string;
	readonly args?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
	readonly cwd?: string;
	/** Explicit environment inheritance policy. Omitted preserves the transport default. */
	readonly inheritEnv?: boolean;
	readonly url?: undefined;
	readonly headers?: undefined;
}

export type { McpHttpServerConfig } from "./http-framing.ts";

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpServerStatus {
	readonly name: string;
	readonly state: McpServerState;
	readonly toolCount: number;
	/** True while an earlier native transport still owns its process/stdio close. */
	readonly retiring?: boolean;
	/** Failure reason when `state` is `failed`. Never contains configured env values. */
	readonly error?: string;
	readonly serverVersion?: string;
	/** Tool names excluded because their descriptions carried prompt-injection payloads. */
	readonly quarantinedTools?: readonly string[];
}

export interface McpManagerOptions {
	readonly servers: readonly McpServerConfig[];
	readonly cwd?: string;
	readonly clientInfo?: { readonly name: string; readonly version: string };
	readonly callTimeoutMs?: number;
	/** Concurrent connect/handshake/catalog attempts, default 4. Does not limit enabled servers. */
	readonly connectionConcurrency?: number;
	/** Injected for tests so the manager can be exercised without spawning processes. */
	readonly createClient?: (options: McpClientOptions) => McpClient;
	/** Publish ready catalog replacements; retain failed handles until recovery so host tool selections survive. */
	readonly onToolsChanged?: (tools: readonly ToolDefinition<TSchema, McpToolDetails>[]) => void;
}

export interface McpAttachOptions {
	readonly servers?: readonly McpServerConfig[];
	readonly callTimeoutMs?: number;
}

export interface ServerRuntime {
	readonly config: McpServerConfig;
	state: McpServerState;
	client?: McpClient;
	tools: ToolDefinition<TSchema, McpToolDetails>[];
	/** Last admitted catalog, retained through a transient outage and cleared on close. */
	lastReadyTools?: readonly ToolDefinition<TSchema, McpToolDetails>[];
	quarantinedTools: string[];
	error?: string;
	connecting?: Promise<void>;
	connectingGeneration?: number;
	/** Client owned by the in-flight attempt, not yet published. */
	pendingClient?: McpClient;
	generation: number;
	/** A replaced/failed direct process still owns its stdio lifetime. */
	retiring?: Promise<void>;
}

/** Isolates one attempt, including construction errors, under its generation owner. */
export async function connectMcpRuntime(
	runtime: ServerRuntime,
	generation: number,
	options: McpManagerOptions,
): Promise<void> {
	let client: McpClient | undefined;
	const isCurrent = () => runtime.generation === generation && runtime.pendingClient === client;
	try {
		const clientOptions: McpClientOptions = {
			name: runtime.config.name,
			clientInfo: options.clientInfo,
			requestTimeoutMs: runtime.config.requestTimeoutMs,
			handshakeTimeoutMs: runtime.config.handshakeTimeoutMs,
			transport:
				typeof runtime.config.url === "string"
					? { url: runtime.config.url, headers: runtime.config.headers }
					: {
							command: runtime.config.command,
							args: runtime.config.args,
							env: runtime.config.env,
							inheritEnv: runtime.config.inheritEnv,
							cwd: runtime.config.cwd ?? options.cwd,
						},
		};
		const ownedClient = options.createClient?.(clientOptions) ?? new McpClient(clientOptions);
		client = ownedClient;
		runtime.pendingClient = client;
		await client.connect();
		if (!isCurrent()) {
			await retireMcpClient(runtime, client);
			return;
		}
		const schemas = await client.listTools();
		if (!isCurrent()) {
			await retireMcpClient(runtime, client);
			return;
		}
		const definitions = schemas.map((schema) =>
			createMcpToolDefinition(runtime.config.name, ownedClient, schema, {
				callTimeoutMs: options.callTimeoutMs,
				toolTimeoutMs: mcpOuterToolTimeoutMs(options.callTimeoutMs ?? runtime.config.requestTimeoutMs),
			}),
		);
		const admitted: typeof definitions = [];
		const quarantined: string[] = [];
		for (const definition of definitions) {
			if (
				detectMcpDescriptorPromptInjection(definition.description ?? "").patternSignal >
				MCP_QUARANTINE_PATTERN_SIGNAL_THRESHOLD
			) {
				quarantined.push(definition.name);
			} else {
				admitted.push(definition);
			}
		}
		runtime.client = client;
		runtime.pendingClient = undefined;
		runtime.tools = admitted;
		runtime.quarantinedTools = quarantined;
		runtime.state = "ready";
		runtime.error = undefined;
	} catch (error) {
		if (client) await retireMcpClient(runtime, client);
		if (!isCurrent()) return;
		runtime.client = undefined;
		runtime.tools = [];
		runtime.quarantinedTools = [];
		runtime.state = "failed";
		runtime.error = mcpPublicDiagnostic(error, "connect");
	}
}

/** Grace added to the outer tool timer so the MCP deadline (with its cancel notice) fires first. */
const MCP_OUTER_TIMEOUT_GRACE_MS = 5_000;

/** Only a configured MCP deadline pins the outer timer; the 30s default keeps existing behavior. */
export function mcpOuterToolTimeoutMs(mcpTimeoutMs: number | undefined): number | undefined {
	return mcpTimeoutMs === undefined || mcpTimeoutMs <= 0 ? undefined : mcpTimeoutMs + MCP_OUTER_TIMEOUT_GRACE_MS;
}
