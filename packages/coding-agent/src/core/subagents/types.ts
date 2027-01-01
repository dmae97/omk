/**
 * Domain types for OMK's native subagent subsystem (AGY-benchmarked):
 * dynamic type definitions, built-in read-only/full presets, workspace
 * isolation modes (`inherit` | `share` | `branch`), model tiering,
 * persistent bidirectional messaging, and recursive lifecycle cleanup.
 */

import type { ThinkingLevel } from "omk-ai";
import type { LoopGuardCaps, LoopGuardSnapshot, LoopGuardStop } from "../subagent-loop-guard.ts";
import type { ToolName } from "../tools/index.ts";

export interface HibernatedSubagentCheckpoint {
	readonly summary: string;
	readonly turns: number;
	readonly loopGuardSnapshot: LoopGuardSnapshot;
	readonly stopped?: LoopGuardStop;
	readonly resolvedModel?: string;
	readonly hibernatedAt: number;
}

export interface PooledLiveSession<TSession> {
	readonly id: string;
	readonly session: TSession;
	readonly unsubscribe: () => void;
	readonly snapshotGuard: () => LoopGuardSnapshot;
	readonly getGuardStop?: () => LoopGuardStop | undefined;
	readonly extractSummary: () => string;
	readonly abort: () => Promise<void>;
	readonly dispose: () => void;
	readonly modelLabel?: string;
	turns: number;
	lastActiveAt: number;
	activeCount: number;
	reused?: boolean;
}

export interface SubagentSessionPoolOptions {
	readonly maxResidentSessions?: number;
	readonly idleTtlMs?: number;
	readonly maxCheckpoints?: number;
	readonly maxDisposedTombstones?: number;
	readonly maxSummaryChars?: number;
	readonly now?: () => number;
}

export interface SubagentSessionPoolStats {
	readonly liveCount: number;
	readonly inflightCount: number;
	readonly busyCount: number;
	readonly hibernatedCount: number;
	readonly disposedTombstones: number;
	readonly totalEvictions: number;
	readonly totalZombiePrevented: number;
}

export const NATIVE_SUBAGENTS_ENV = "OMK_NATIVE_SUBAGENTS";

export type SubagentModelTier = "inherit" | "flash_lite" | "flash" | "pro";
export type SubagentWorkspaceMode = "inherit" | "share" | "branch";
export type SubagentLiveState = "running" | "idle" | "failed" | "killed";
export type SubagentArchetype = "readonly_scout" | "adversarial_auditor" | "formal_verifier" | "mutating_builder";
export type SubagentSource = "builtin" | "user" | "project" | "external" | "runtime";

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
	/** Optional explicit tool allowlist normalized to OMK ToolName values. */
	readonly allowedTools?: readonly ToolName[];
	/** Default model tier (`inherit` | `flash_lite` | `flash` | `pro` | `provider/id`). */
	readonly defaultModelTier?: string;
	/** Default workspace isolation mode (`inherit` for readers, `share` for writers). */
	readonly defaultWorkspaceMode?: SubagentWorkspaceMode;
	/** Default thinking level calibrated by archetype. */
	readonly defaultThinkingLevel?: ThinkingLevel;
	/** Optional archetype classification assigned during normalization. */
	readonly archetype?: SubagentArchetype;
	/** Where this spec originated. */
	readonly source?: SubagentSource;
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
	readonly thinkingLevel?: ThinkingLevel;
	readonly workspace: SubagentWorkspaceHandle;
	readonly depth: number;
	readonly signal: AbortSignal;
}

export interface SubagentTurnResult {
	readonly text: string;
	readonly resolvedModel?: string;
	readonly loopGuardStop?: LoopGuardStop;
}

export interface SubagentManagerMemoryStats {
	readonly liveInstances: number;
	readonly activeInstances: number;
	readonly killedHistory: number;
	readonly queuedMessages: number;
	readonly pool?: SubagentSessionPoolStats;
}

export interface SubagentRunner {
	runTurn(request: SubagentTurnRequest): Promise<SubagentTurnResult>;
	disposeInstance?(subagentId: string): Promise<void> | void;
	evictIdle?(forceAll?: boolean): Promise<number> | number;
	getMemoryStats?(): SubagentSessionPoolStats;
}
