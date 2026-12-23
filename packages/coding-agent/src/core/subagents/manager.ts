/**
 * AGY-benchmarked native SubagentManager.
 *
 * Manages per-session subagent definitions (`define`), asynchronous background
 * invocation (`invoke`), persistent follow-up messaging (`sendMessage`), live
 * inspection (`list`), and recursive descendant/workspace teardown (`kill`,
 * `killAll`).
 */

import { randomUUID } from "node:crypto";
import {
	buildSubagentSnapshot,
	type ManagedSubagentRecord,
	previewSubagentText,
	SubagentTypeRegistry,
} from "./registry.ts";
import type {
	DefineSubagentInput,
	InvokeSubagentInput,
	SubagentInstanceSnapshot,
	SubagentNotification,
	SubagentRunner,
	SubagentTurnCost,
	SubagentTurnResult,
	SubagentTypeSpec,
} from "./types.ts";
import { cleanupSubagentWorkspace, type GitCommandRunner, prepareSubagentWorkspace } from "./workspace-isolation.ts";

export const DEFAULT_MAX_SUBAGENT_DEPTH = 1;
export const DEFAULT_MAX_ACTIVE_SUBAGENTS = 6;

export interface SubagentManagerOptions {
	readonly cwd: string;
	readonly runner: SubagentRunner;
	readonly maxDepth?: number;
	readonly maxActive?: number;
	readonly git?: GitCommandRunner;
	readonly now?: () => number;
	readonly onNotification?: (notification: SubagentNotification) => void;
	/** Called once per started turn, including failed and killed ones. */
	readonly onTurnCost?: (cost: SubagentTurnCost) => void;
}

export class SubagentManager {
	private readonly cwd: string;
	private readonly runner: SubagentRunner;
	private readonly maxDepth: number;
	private readonly maxActive: number;
	private readonly git?: GitCommandRunner;
	private readonly now: () => number;
	private readonly onNotification?: (notification: SubagentNotification) => void;
	private readonly onTurnCost?: (cost: SubagentTurnCost) => void;
	private readonly registry = new SubagentTypeRegistry();
	private readonly instances = new Map<string, ManagedSubagentRecord>();
	private seq = 0;

	constructor(options: SubagentManagerOptions) {
		this.cwd = options.cwd;
		this.runner = options.runner;
		this.maxDepth = options.maxDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
		this.maxActive = options.maxActive ?? DEFAULT_MAX_ACTIVE_SUBAGENTS;
		this.git = options.git;
		this.now = options.now ?? Date.now;
		this.onNotification = options.onNotification;
		this.onTurnCost = options.onTurnCost;
	}

	listTypes(): SubagentTypeSpec[] {
		return this.registry.list();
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
		const depth = parent ? parent.depth + 1 : 1;
		if (depth > this.maxDepth) {
			throw new Error(`Subagent depth ${depth} exceeds max depth ${this.maxDepth}.`);
		}
		if (this.countActive() >= this.maxActive) {
			throw new Error(`Active subagent limit (${this.maxActive}) reached. Kill idle/finished workers first.`);
		}

		const mode = input.workspace ?? "inherit";
		const id = `subagent-${++this.seq}-${randomUUID().slice(0, 8)}`;
		const baseCwd = parent?.workspace.cwd ?? this.cwd;
		const workspace = await prepareSubagentWorkspace(mode, baseCwd, id, this.git);
		const createdAt = this.now();

		const record: ManagedSubagentRecord = {
			id,
			spec,
			role,
			modelTier: input.model?.trim() || "inherit",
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
		if (!record) throw new Error(`Unknown subagent '${targetId}'.`);
		if (record.state === "killed") {
			throw new Error(`Subagent '${targetId}' has been killed and cannot receive messages.`);
		}
		const trimmed = message.trim();
		if (!trimmed) throw new Error("Message to subagent must be non-empty.");
		record.queue.push(trimmed);
		record.updatedAt = this.now();
		this.pumpQueue(record);
		return buildSubagentSnapshot(record);
	}

	list(parentId?: string): SubagentInstanceSnapshot[] {
		const out: SubagentInstanceSnapshot[] = [];
		for (const record of this.instances.values()) {
			if (parentId !== undefined && record.parentId !== parentId) continue;
			if (parentId === undefined && record.parentId !== undefined) continue;
			out.push(buildSubagentSnapshot(record));
		}
		return out;
	}

	get(id: string): SubagentInstanceSnapshot | undefined {
		const record = this.instances.get(id);
		return record ? buildSubagentSnapshot(record) : undefined;
	}

	async waitForIdle(id: string): Promise<SubagentInstanceSnapshot> {
		const record = this.instances.get(id);
		if (!record) throw new Error(`Unknown subagent '${id}'.`);
		while (record.activeTask) await record.activeTask;
		return buildSubagentSnapshot(record);
	}

	async kill(ids: readonly string[]): Promise<string[]> {
		const toKill = new Set<string>();
		const collect = (id: string) => {
			if (toKill.has(id) || !this.instances.has(id)) return;
			toKill.add(id);
			for (const candidate of this.instances.values()) {
				if (candidate.parentId === id) collect(candidate.id);
			}
		};
		for (const id of ids) collect(id);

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
			killed.push(id);
		}
		return killed;
	}

	async killAll(): Promise<string[]> {
		const liveIds = [...this.instances.values()].filter((r) => r.state !== "killed").map((r) => r.id);
		return this.kill(liveIds);
	}

	private countActive(): number {
		let count = 0;
		for (const record of this.instances.values()) if (record.state !== "killed") count += 1;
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
				record.loopGuardStop = undefined;
				record.updatedAt = this.now();

				let costUsd: number | undefined;

				try {
					let result: SubagentTurnResult;
					try {
						result = await this.runner.runTurn({
							id: record.id,
							spec: record.spec,
							role: record.role,
							prompt,
							isFollowUp: record.turns > 0,
							modelTier: record.modelTier,
							workspace: record.workspace,
							depth: record.depth,
							signal: controller.signal,
							reportCost: (cost) => {
								costUsd = cost;
							},
						});
					} finally {
						// Before the kill check and the report, so every turn is charged before it can be read.
						this.onTurnCost?.({ subagentId: record.id, costUsd });
					}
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
		});
		record.activeTask = task;
	}

	private notify(record: ManagedSubagentRecord, state: "idle" | "failed", content: string): void {
		try {
			this.onNotification?.({
				subagentId: record.id,
				role: record.role,
				typeName: record.spec.name,
				state,
				content,
				turns: record.turns,
				timestamp: this.now(),
			});
		} catch {
			// Notification sink failures must never crash worker settlement.
		}
	}
}
