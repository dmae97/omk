/**
 * AGY-benchmarked native SubagentManager.
 *
 * Manages per-session subagent definitions (`define`), asynchronous background
 * invocation (`invoke`), persistent follow-up messaging (`sendMessage`), live
 * inspection (`list`), and recursive descendant/workspace teardown (`kill`,
 * `killAll`).
 */

import { randomUUID } from "node:crypto";
import type { SubagentSearchMatch } from "./catalog-search.ts";
import {
	buildManagerMemoryStats,
	buildSubagentSnapshot,
	collectKillSubtree,
	emitSubagentNotification,
	KilledSubagentHistory,
	listDirectSnapshots,
	type ManagedSubagentRecord,
	previewSubagentText,
	SubagentTypeRegistry,
} from "./registry.ts";
import type {
	DefineSubagentInput,
	InvokeSubagentInput,
	SubagentInstanceSnapshot,
	SubagentManagerMemoryStats,
	SubagentNotification,
	SubagentRunner,
	SubagentTypeSpec,
} from "./types.ts";
import { cleanupSubagentWorkspace, type GitCommandRunner, prepareSubagentWorkspace } from "./workspace-isolation.ts";

export const DEFAULT_MAX_SUBAGENT_DEPTH = 1;
export const DEFAULT_MAX_ACTIVE_SUBAGENTS = 6;
export const DEFAULT_MAX_KILLED_HISTORY = 32;
export const DEFAULT_MAX_QUEUE_LENGTH = 32;

export interface SubagentManagerOptions {
	readonly cwd: string;
	readonly runner: SubagentRunner;
	readonly maxDepth?: number;
	readonly maxActive?: number;
	readonly maxKilledHistory?: number;
	readonly maxQueueLength?: number;
	readonly discoveredSpecs?: readonly SubagentTypeSpec[];
	readonly git?: GitCommandRunner;
	readonly now?: () => number;
	readonly onNotification?: (notification: SubagentNotification) => void;
	readonly onSettled?: (stats: SubagentManagerMemoryStats) => Promise<void> | void;
}

export class SubagentManager {
	private readonly cwd: string;
	private readonly runner: SubagentRunner;
	private readonly maxDepth: number;
	private readonly maxActive: number;
	private readonly maxQueueLength: number;
	private readonly git?: GitCommandRunner;
	private readonly now: () => number;
	private readonly onNotification?: (notification: SubagentNotification) => void;
	private readonly onSettled?: (stats: SubagentManagerMemoryStats) => Promise<void> | void;
	private readonly registry = new SubagentTypeRegistry();
	private readonly instances = new Map<string, ManagedSubagentRecord>();
	private readonly killedHistory: KilledSubagentHistory;
	private seq = 0;

	constructor(options: SubagentManagerOptions) {
		this.cwd = options.cwd;
		this.runner = options.runner;
		this.maxDepth = options.maxDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
		this.maxActive = options.maxActive ?? DEFAULT_MAX_ACTIVE_SUBAGENTS;
		this.maxQueueLength = options.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH;
		this.killedHistory = new KilledSubagentHistory(options.maxKilledHistory ?? DEFAULT_MAX_KILLED_HISTORY);
		this.git = options.git;
		this.now = options.now ?? Date.now;
		this.onNotification = options.onNotification;
		this.onSettled = options.onSettled;
		if (options.discoveredSpecs && options.discoveredSpecs.length > 0) {
			this.registry.registerDiscovered(options.discoveredSpecs);
		}
	}

	listTypes(): SubagentTypeSpec[] {
		return this.registry.list();
	}

	discoverTypes(query = "", limit = 10): SubagentSearchMatch[] {
		return this.registry.search(query, limit);
	}

	define(input: DefineSubagentInput): SubagentTypeSpec {
		return this.registry.define(input);
	}

	async invoke(input: InvokeSubagentInput): Promise<SubagentInstanceSnapshot> {
		const spec = this.registry.get(input.typeName.trim());
		if (!spec) {
			throw new Error(`Unknown subagent type '${input.typeName}'. Available: ${this.registry.names().join(", ")}.`);
		}
		const role = input.role.trim();
		const prompt = input.prompt.trim();
		if (!role) throw new Error("Subagent role must be non-empty.");
		if (!prompt) throw new Error("Subagent prompt must be non-empty.");

		const parent = input.parentId ? this.instances.get(input.parentId) : undefined;
		if (input.parentId && !parent) throw new Error(`Parent subagent '${input.parentId}' is not active or killed.`);
		const depth = parent ? parent.depth + 1 : 1;
		if (depth > this.maxDepth) {
			throw new Error(`Subagent depth ${depth} exceeds max depth ${this.maxDepth}.`);
		}
		if (this.countActive() >= this.maxActive) {
			throw new Error(`Active subagent limit (${this.maxActive}) reached. Kill idle/finished workers first.`);
		}

		const mode = input.workspace ?? spec.defaultWorkspaceMode ?? "inherit";
		const id = `subagent-${++this.seq}-${randomUUID().slice(0, 8)}`;
		const baseCwd = parent?.workspace.cwd ?? this.cwd;
		const workspace = await prepareSubagentWorkspace(mode, baseCwd, id, this.git);
		const createdAt = this.now();

		const record: ManagedSubagentRecord = {
			id,
			spec,
			role,
			modelTier: input.model?.trim() || spec.defaultModelTier || "inherit",
			workspace,
			parentId: input.parentId,
			depth,
			createdAt,
			updatedAt: createdAt,
			state: "running",
			turns: 0,
			queue: [prompt],
		};
		this.instances.set(id, record);
		this.pumpQueue(record);
		return buildSubagentSnapshot(record);
	}

	sendMessage(targetId: string, message: string): SubagentInstanceSnapshot {
		const record = this.instances.get(targetId);
		if (!record) {
			if (this.killedHistory.get(targetId)) throw new Error(`Subagent '${targetId}' has been killed.`);
			throw new Error(`Unknown subagent '${targetId}'.`);
		}
		if (record.state === "killed") throw new Error(`Subagent '${targetId}' has been killed.`);
		const trimmed = message.trim();
		if (!trimmed) throw new Error("Message to subagent must be non-empty.");
		if (record.queue.length >= this.maxQueueLength) {
			throw new Error(`Subagent '${targetId}' message queue limit (${this.maxQueueLength}) reached.`);
		}
		record.queue.push(trimmed);
		record.updatedAt = this.now();
		this.pumpQueue(record);
		return buildSubagentSnapshot(record);
	}

	list(parentId?: string): SubagentInstanceSnapshot[] {
		return listDirectSnapshots(this.instances, parentId);
	}

	get(id: string): SubagentInstanceSnapshot | undefined {
		const record = this.instances.get(id);
		return record ? buildSubagentSnapshot(record) : this.killedHistory.get(id);
	}

	async reclaimIdleSessions(forceAll = false): Promise<number> {
		return (await this.runner.evictIdle?.(forceAll)) ?? 0;
	}

	memoryStats(): SubagentManagerMemoryStats {
		return buildManagerMemoryStats(this.instances, this.killedHistory.size, this.runner);
	}

	async waitForIdle(id: string): Promise<SubagentInstanceSnapshot> {
		const record = this.instances.get(id);
		if (!record) throw new Error(`Unknown subagent '${id}'.`);
		while (record.activeTask) await record.activeTask;
		return buildSubagentSnapshot(record);
	}

	async kill(ids: readonly string[]): Promise<string[]> {
		const toKill = collectKillSubtree(this.instances, ids);
		const killed: string[] = [];
		for (const id of toKill) {
			const record = this.instances.get(id);
			if (!record || record.state === "killed") continue;
			record.state = "killed";
			record.queue.length = 0;
			record.abortController?.abort();
			record.updatedAt = this.now();
			await record.activeTask?.catch(() => {});
			await Promise.resolve(this.runner.disposeInstance?.(id)).catch(() => {});
			if (!(await cleanupSubagentWorkspace(record.workspace, this.git))) record.keptWorkspace = record.workspace.cwd;
			this.killedHistory.record(buildSubagentSnapshot(record));
			this.instances.delete(id);
			killed.push(id);
		}
		return killed;
	}

	getKeptWorkspace(id: string): string | undefined {
		return this.killedHistory.getKeptWorkspace(id) ?? this.get(id)?.keptWorkspace;
	}

	async killAll(): Promise<string[]> {
		return this.kill([...this.instances.values()].filter((r) => r.state !== "killed").map((r) => r.id));
	}

	private countActive(): number {
		let count = 0;
		for (const r of this.instances.values()) if (r.state !== "killed") count += 1;
		return count;
	}

	private isKilled(record: ManagedSubagentRecord): boolean {
		return record.state === "killed";
	}

	private pumpQueue(record: ManagedSubagentRecord): void {
		if (record.activeTask || this.isKilled(record) || record.queue.length === 0) return;
		const run = async () => {
			while (record.queue.length > 0 && !this.isKilled(record)) {
				const prompt = record.queue.shift()!;
				const controller = new AbortController();
				record.abortController = controller;
				record.state = "running";
				record.error = undefined;
				record.updatedAt = this.now();

				try {
					const result = await this.runner.runTurn({
						id: record.id,
						spec: record.spec,
						role: record.role,
						prompt,
						isFollowUp: record.turns > 0,
						modelTier: record.modelTier,
						thinkingLevel: record.spec.defaultThinkingLevel,
						workspace: record.workspace,
						depth: record.depth,
						signal: controller.signal,
					});
					if (this.isKilled(record)) break;
					record.turns += 1;
					if (result.resolvedModel) record.resolvedModel = result.resolvedModel;
					if (result.loopGuardStop) record.loopGuardStop = result.loopGuardStop;
					record.lastMessagePreview = previewSubagentText(result.text);
					record.state = result.loopGuardStop ? "failed" : "idle";
					if (result.loopGuardStop) record.error = result.loopGuardStop.message;
					record.updatedAt = this.now();
					this.notify(record, result.loopGuardStop ? "failed" : "idle", result.text);
				} catch (error) {
					if (this.isKilled(record)) break;
					const message = error instanceof Error ? error.message : String(error);
					record.turns += 1;
					record.state = "failed";
					record.error = message;
					record.lastMessagePreview = previewSubagentText(message);
					record.updatedAt = this.now();
					this.notify(record, "failed", message);
				} finally {
					record.abortController = undefined;
				}
			}
		};
		const task = run().finally(() => {
			if (record.activeTask === task) record.activeTask = undefined;
			void Promise.resolve(this.onSettled?.(this.memoryStats())).catch(() => {});
		});
		record.activeTask = task;
	}

	private notify(record: ManagedSubagentRecord, state: "idle" | "failed", content: string): void {
		emitSubagentNotification(this.onNotification, record, state, content, this.now());
	}
}
