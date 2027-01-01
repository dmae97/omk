/**
 * Opt-in AGY-benchmarked native subagent extension (`OMK_NATIVE_SUBAGENTS=1`).
 *
 * Registers four tools when explicitly enabled:
 * - `define_subagent`: declare a reusable subagent type with capability flags
 * - `invoke_subagent`: launch a background subagent with role, model tier, and workspace mode
 * - `send_message`: continue an existing live subagent by ID instead of spawning a new one
 * - `manage_subagents`: list active subagents or recursively kill workers and their worktrees
 *
 * Stays completely unregistered when `OMK_NATIVE_SUBAGENTS` is off (G0 parity).
 */

import { StringEnum, Type } from "omk-ai";
import { createSubagentMemoryGuardHook, resetMemoryLeakSnapshot } from "../../memory-leak-detector.ts";
import { discoverSubagentSpecs } from "../../subagents/agent-discovery.ts";
import { formatSubagentDiscovery } from "../../subagents/catalog-search.ts";
import { SubagentManager } from "../../subagents/manager.ts";
import { getDefaultSubagentRunnerFactory } from "../../subagents/runner-hook.ts";
import { NATIVE_SUBAGENTS_ENV, type SubagentNotification, type SubagentRunner } from "../../subagents/types.ts";
import type { ExtensionAPI, ExtensionContext } from "../types.ts";

export interface NativeSubagentsExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly runnerFactory?: (ctx: ExtensionContext) => Promise<SubagentRunner> | SubagentRunner;
	readonly maxDepth?: number;
	readonly maxActive?: number;
	readonly autoDiscover?: boolean;
	readonly agentDir?: string;
	readonly hasExternalSubagentTool?: boolean;
}

export function isNativeSubagentsEnabled(
	env: NodeJS.ProcessEnv = process.env,
	options: { readonly hasExternalSubagentTool?: boolean } = {},
): boolean {
	const raw = env[NATIVE_SUBAGENTS_ENV]?.trim().toLowerCase();
	if (raw === "auto") return options.hasExternalSubagentTool !== true;
	return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function formatNotification(note: SubagentNotification): string {
	return [
		`[Subagent ${note.state}] ${note.role} (${note.typeName}, id=${note.subagentId}, turns=${note.turns})`,
		note.content,
	].join("\n");
}

function formatKilled(mgr: SubagentManager, killed: readonly string[]): string {
	const kept = killed.flatMap((id) => mgr.getKeptWorkspace(id) ?? []);
	return [
		`Killed ${killed.length} subagent(s): ${killed.join(", ") || "none"}.`,
		...kept.map((path) => `Kept ${path}: it holds uncommitted files or unmerged commits.`),
	].join("\n");
}

export function createNativeSubagentsExtension(options: NativeSubagentsExtensionOptions = {}) {
	return function nativeSubagentsExtension(omk: ExtensionAPI): void {
		if (!isNativeSubagentsEnabled(options.env, { hasExternalSubagentTool: options.hasExternalSubagentTool })) return;

		let manager: SubagentManager | undefined;

		const getOrCreateManager = async (ctx: ExtensionContext): Promise<SubagentManager> => {
			if (manager) return manager;
			let runner: SubagentRunner;
			if (options.runnerFactory) {
				runner = await options.runnerFactory(ctx);
			} else {
				const factory = getDefaultSubagentRunnerFactory();
				if (!factory) {
					throw new Error("Native subagent session runner is not registered in this runtime.");
				}
				runner = factory({
					getModel: () => ctx.model,
					getThinkingLevel: () => {
						const level = omk.getThinkingLevel?.();
						return level && level !== "off" ? level : undefined;
					},
					modelRegistry: ctx.modelRegistry,
				});
			}
			const discoveredSpecs =
				options.autoDiscover === false
					? undefined
					: discoverSubagentSpecs({ cwd: ctx.cwd, agentDir: options.agentDir });
			const memHook = createSubagentMemoryGuardHook(
				options.env ?? process.env,
				async (forceAll) => (await manager?.reclaimIdleSessions(forceAll)) ?? 0,
			);
			const onSettled = memHook
				? (st: { liveInstances: number; pool?: { liveCount: number } }) =>
						memHook(Math.max(st.liveInstances, st.pool?.liveCount ?? 0))
				: undefined;
			manager = new SubagentManager({
				cwd: ctx.cwd,
				runner,
				maxDepth: options.maxDepth,
				maxActive: options.maxActive,
				discoveredSpecs,
				onSettled,
				onNotification: (note) => {
					omk.sendMessage(
						{ customType: "subagent_message", content: formatNotification(note), display: true, details: note },
						{ deliverAs: "followUp", triggerTurn: true },
					);
				},
			});
			return manager;
		};

		omk.on("session_shutdown", async () => {
			if (!manager) return;
			const current = manager;
			manager = undefined;
			resetMemoryLeakSnapshot();
			await current.killAll();
		});

		omk.registerTool({
			name: "define_subagent",
			label: "Define subagent",
			description:
				"Define a reusable custom subagent type for this session with scoped write, MCP, and nested-subagent capabilities.",
			parameters: Type.Object({
				name: Type.String({ description: "Unique lowercase slug name for the subagent type." }),
				description: Type.String({ description: "What this subagent does and when to invoke it." }),
				systemPrompt: Type.String({ description: "System prompt instructions for workers of this type." }),
				enableWriteTools: Type.Optional(Type.Boolean({ description: "Grant edit, write, and bash tools." })),
				enableMcpTools: Type.Optional(Type.Boolean({ description: "Grant access to MCP tools." })),
				enableSubagentTools: Type.Optional(Type.Boolean({ description: "Grant nested subagent tools." })),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const mgr = await getOrCreateManager(ctx);
				const spec = mgr.define(params);
				return {
					content: [
						{ type: "text", text: `Defined subagent type '${spec.name}' (write=${spec.enableWriteTools}).` },
					],
					details: spec,
				};
			},
		});

		omk.registerTool({
			name: "invoke_subagent",
			label: "Invoke subagent",
			description:
				"Launch a subagent asynchronously in the background; it notifies you reactively when done or blocked. Built-in types: self, research, reviewer, verifier.",
			parameters: Type.Object({
				typeName: Type.String({
					description: "Built-in or defined subagent type name (e.g. research, reviewer, verifier, self).",
				}),
				role: Type.String({ description: "Distinct 2-5 word job title differentiating sibling subagents." }),
				prompt: Type.String({ description: "Clear task brief including expected deliverable format." }),
				model: Type.Optional(
					Type.String({
						description: "Model tier: inherit (default), flash_lite, flash, pro, or provider/modelId.",
					}),
				),
				workspace: Type.Optional(
					StringEnum(["inherit", "share", "branch"] as const, {
						description:
							"inherit (default) reuses parent cwd; share creates detached worktree; branch creates a branch worktree.",
					}),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const mgr = await getOrCreateManager(ctx);
				const snapshot = await mgr.invoke(params);
				return {
					content: [
						{
							type: "text",
							text: `Launched subagent '${snapshot.id}' (role=${snapshot.role}, type=${snapshot.typeName}, workspace=${snapshot.workspaceMode}, state=${snapshot.state}). It will notify you when done.`,
						},
					],
					details: snapshot,
				};
			},
		});

		omk.registerTool({
			name: "send_message",
			label: "Message subagent",
			description:
				"Send a follow-up message to an existing live subagent by ID instead of spawning a duplicate worker.",
			parameters: Type.Object({
				recipient: Type.String({ description: "Subagent ID returned by invoke_subagent or manage_subagents." }),
				message: Type.String({ description: "Follow-up prompt or guidance to deliver." }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const mgr = await getOrCreateManager(ctx);
				const snapshot = mgr.sendMessage(params.recipient, params.message);
				return {
					content: [
						{
							type: "text",
							text: `Queued message for subagent '${snapshot.id}' (${snapshot.role}, state=${snapshot.state}).`,
						},
					],
					details: snapshot,
				};
			},
		});

		omk.registerTool({
			name: "manage_subagents",
			label: "Manage subagents",
			description:
				"List active subagents, discover available agent types on demand, or kill specific/all subagents and tear down ephemeral workspaces.",
			parameters: Type.Object({
				action: StringEnum(["list", "discover", "kill", "kill_all"] as const, {
					description:
						"list reports direct subagents; discover searches registered agent types; kill terminates conversationIds; kill_all terminates all.",
				}),
				query: Type.Optional(
					Type.String({ description: "Search query for action='discover' (English or Korean)." }),
				),
				limit: Type.Optional(
					Type.Number({ description: "Maximum number of matches for action='discover' (default 10)." }),
				),
				conversationIds: Type.Optional(
					Type.Array(Type.String(), { description: "Subagent IDs to kill (required for action='kill')." }),
				),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const mgr = await getOrCreateManager(ctx);
				if (params.action === "discover") {
					const matches = mgr.discoverTypes(params.query ?? "", params.limit ?? 10);
					const totalCount = mgr.listTypes().length;
					return {
						content: [{ type: "text", text: formatSubagentDiscovery(matches, totalCount) }],
						details: {
							matches: matches.map((m) => ({
								name: m.spec.name,
								score: m.score,
								source: m.spec.source,
								archetype: m.spec.archetype,
							})),
							totalCount,
						},
					};
				}
				if (params.action === "list") {
					const items = mgr.list();
					const summary = items.length
						? items
								.map(
									(s) =>
										`- ${s.id} | ${s.role} (${s.typeName}) | ${s.state} | ws=${s.workspaceMode} | turns=${s.turns}`,
								)
								.join("\n")
						: "No active subagents.";
					return { content: [{ type: "text", text: summary }], details: { subagents: items } };
				}
				if (params.action === "kill_all") {
					const killed = await mgr.killAll();
					return { content: [{ type: "text", text: formatKilled(mgr, killed) }], details: { killed } };
				}
				const ids = params.conversationIds ?? [];
				if (ids.length === 0) throw new Error("conversationIds is required when action is 'kill'.");
				const killed = await mgr.kill(ids);
				return { content: [{ type: "text", text: formatKilled(mgr, killed) }], details: { killed } };
			},
		});
	};
}

export default createNativeSubagentsExtension();
