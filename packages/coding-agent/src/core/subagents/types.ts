/**
 * Domain types for OMK's native subagent subsystem (AGY-benchmarked):
 * dynamic type definitions, built-in read-only/full presets, workspace
 * isolation modes (`inherit` | `share` | `branch`), model tiering,
 * persistent bidirectional messaging, and recursive lifecycle cleanup.
 */

import type { LoopGuardCaps, LoopGuardStop } from "../subagent-loop-guard.ts";

export const NATIVE_SUBAGENTS_ENV = "OMK_NATIVE_SUBAGENTS";

/** Lead-session entry for one worker turn's provider spend; `costUsd: null` means unknown. */
export const SUBAGENT_COST_ENTRY = "subagent_turn_cost";

export type SubagentModelTier = "inherit" | "flash_lite" | "flash" | "pro";
export type SubagentWorkspaceMode = "inherit" | "share" | "branch";
export type SubagentLiveState = "running" | "idle" | "failed" | "killed";

export interface SubagentTypeSpec {
	readonly name: string;
	readonly description: string;
	readonly systemPrompt: string;
	/** Grants edit, write, and bash tools; when false, worker is strictly read-only. */
	readonly enableWriteTools: boolean;
	/** Grants access to parent MCP tools when available. */
	readonly enableMcpTools: boolean;
	/** Allows defining/invoking nested subagents up to `maxDepth`. */
	readonly enableSubagentTools: boolean;
	/** Optional default loop-guard caps applied to workers of this type. */
	readonly defaultCaps?: LoopGuardCaps;
	/** True for built-in presets that cannot be overwritten via `define_subagent`. */
	readonly builtIn?: boolean;
}

export interface DefineSubagentInput {
	readonly name: string;
	readonly description: string;
	readonly systemPrompt: string;
	readonly enableWriteTools?: boolean;
	readonly enableMcpTools?: boolean;
	readonly enableSubagentTools?: boolean;
	readonly defaultCaps?: LoopGuardCaps;
}

export interface InvokeSubagentInput {
	readonly typeName: string;
	readonly role: string;
	readonly prompt: string;
	readonly model?: SubagentModelTier | string;
	readonly workspace?: SubagentWorkspaceMode;
	readonly parentId?: string;
}

export interface SubagentWorkspaceHandle {
	readonly mode: SubagentWorkspaceMode;
	readonly cwd: string;
	readonly ephemeral: boolean;
	readonly branchName?: string;
	readonly parentCwd: string;
}

export interface SubagentInstanceSnapshot {
	readonly id: string;
	readonly typeName: string;
	readonly role: string;
	readonly modelTier: string;
	readonly resolvedModel?: string;
	readonly workspaceMode: SubagentWorkspaceMode;
	readonly cwd: string;
	readonly parentId?: string;
	readonly depth: number;
	readonly state: SubagentLiveState;
	readonly turns: number;
	readonly lastMessagePreview?: string;
	readonly error?: string;
	readonly keptWorkspace?: string;
	readonly loopGuardStop?: LoopGuardStop;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface SubagentNotification {
	readonly subagentId: string;
	readonly role: string;
	readonly typeName: string;
	readonly state: "idle" | "failed";
	readonly content: string;
	readonly turns: number;
	readonly timestamp: number;
}

export interface SubagentTurnRequest {
	readonly id: string;
	readonly spec: SubagentTypeSpec;
	readonly role: string;
	readonly prompt: string;
	readonly isFollowUp: boolean;
	readonly modelTier: string;
	readonly workspace: SubagentWorkspaceHandle;
	readonly depth: number;
	readonly signal: AbortSignal;
	/** Report the turn's provider spend, `undefined` if unknown. A turn that never reports counts as unknown. */
	readonly reportCost: (costUsd: number | undefined) => void;
}

export interface SubagentTurnCost {
	readonly subagentId: string;
	/** `undefined` when the turn's spend is unknown; never 0 for unknown. */
	readonly costUsd: number | undefined;
}

export interface SubagentTurnResult {
	readonly text: string;
	readonly resolvedModel?: string;
	readonly loopGuardStop?: LoopGuardStop;
}

export interface SubagentRunner {
	runTurn(request: SubagentTurnRequest): Promise<SubagentTurnResult>;
	disposeInstance?(subagentId: string): Promise<void> | void;
}
