/**
 * Type registry and snapshot helpers for native subagents.
 */

import { type SubagentSearchMatch, searchSubagentSpecs } from "./catalog-search.ts";
import { BUILTIN_SUBAGENT_PRESETS } from "./presets.ts";
import type {
	DefineSubagentInput,
	SubagentInstanceSnapshot,
	SubagentLiveState,
	SubagentManagerMemoryStats,
	SubagentNotification,
	SubagentRunner,
	SubagentTypeSpec,
	SubagentWorkspaceHandle,
} from "./types.ts";

const TYPE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export interface ManagedSubagentRecord {
	/** Worktree left on disk by kill because it holds unsaved work. */
	keptWorkspace?: string;
	readonly id: string;
	readonly spec: SubagentTypeSpec;
	readonly role: string;
	readonly modelTier: string;
	readonly workspace: SubagentWorkspaceHandle;
	readonly parentId?: string;
	readonly depth: number;
	readonly createdAt: number;
	state: SubagentLiveState;
	turns: number;
	resolvedModel?: string;
	lastMessagePreview?: string;
	error?: string;
	loopGuardStop?: SubagentInstanceSnapshot["loopGuardStop"];
	updatedAt: number;
	abortController?: AbortController;
	queue: string[];
	activeTask?: Promise<void>;
}

export function previewSubagentText(text: string, maxChars = 240): string {
	const compact = text.trim().replace(/\s+/g, " ");
	return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

export function buildSubagentSnapshot(record: ManagedSubagentRecord): SubagentInstanceSnapshot {
	return {
		id: record.id,
		typeName: record.spec.name,
		role: record.role,
		modelTier: record.modelTier,
		...(record.resolvedModel ? { resolvedModel: record.resolvedModel } : {}),
		workspaceMode: record.workspace.mode,
		cwd: record.workspace.cwd,
		...(record.parentId ? { parentId: record.parentId } : {}),
		depth: record.depth,
		state: record.state,
		turns: record.turns,
		...(record.lastMessagePreview ? { lastMessagePreview: record.lastMessagePreview } : {}),
		...(record.error ? { error: record.error } : {}),
		...(record.keptWorkspace ? { keptWorkspace: record.keptWorkspace } : {}),
		...(record.loopGuardStop ? { loopGuardStop: record.loopGuardStop } : {}),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
	};
}

export function buildManagerMemoryStats(
	instances: ReadonlyMap<string, ManagedSubagentRecord>,
	killedCount: number,
	runner: SubagentRunner,
): SubagentManagerMemoryStats {
	let activeInstances = 0;
	let queuedMessages = 0;
	for (const r of instances.values()) {
		if (r.state !== "killed") activeInstances += 1;
		queuedMessages += r.queue.length;
	}
	const pool = runner.getMemoryStats?.();
	return {
		liveInstances: instances.size,
		activeInstances,
		killedHistory: killedCount,
		queuedMessages,
		...(pool ? { pool } : {}),
	};
}

export function emitSubagentNotification(
	sink: ((note: SubagentNotification) => void) | undefined,
	record: ManagedSubagentRecord,
	state: "idle" | "failed",
	content: string,
	timestamp: number,
): void {
	try {
		sink?.({
			subagentId: record.id,
			role: record.role,
			typeName: record.spec.name,
			state,
			content,
			turns: record.turns,
			timestamp,
		});
	} catch {}
}

export function listDirectSnapshots(
	instances: ReadonlyMap<string, ManagedSubagentRecord>,
	parentId?: string,
): SubagentInstanceSnapshot[] {
	const out: SubagentInstanceSnapshot[] = [];
	for (const r of instances.values()) {
		if (parentId !== undefined ? r.parentId !== parentId : r.parentId !== undefined) continue;
		out.push(buildSubagentSnapshot(r));
	}
	return out;
}

export function collectKillSubtree(
	instances: ReadonlyMap<string, ManagedSubagentRecord>,
	ids: readonly string[],
): Set<string> {
	const toKill = new Set<string>();
	const collect = (id: string) => {
		if (toKill.has(id) || !instances.has(id)) return;
		toKill.add(id);
		for (const candidate of instances.values()) {
			if (candidate.parentId === id) collect(candidate.id);
		}
	};
	for (const id of ids) collect(id);
	return toKill;
}

export class KilledSubagentHistory {
	private readonly maxEntries: number;
	private readonly entries = new Map<string, SubagentInstanceSnapshot>();
	private readonly kept = new Map<string, string>();
	private readonly maxKept = 128;

	constructor(maxEntries = 32) {
		this.maxEntries = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : 32;
	}

	record(snapshot: SubagentInstanceSnapshot): void {
		if (snapshot.keptWorkspace) {
			this.kept.delete(snapshot.id);
			this.kept.set(snapshot.id, snapshot.keptWorkspace);
			while (this.kept.size > this.maxKept) {
				const oldest = this.kept.keys().next().value;
				if (oldest === undefined) break;
				this.kept.delete(oldest);
			}
		}
		if (this.maxEntries === 0) return;
		this.entries.delete(snapshot.id);
		this.entries.set(snapshot.id, snapshot);
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	get(id: string): SubagentInstanceSnapshot | undefined {
		return this.entries.get(id);
	}

	getKeptWorkspace(id: string): string | undefined {
		return this.kept.get(id) ?? this.entries.get(id)?.keptWorkspace;
	}

	get size(): number {
		return this.entries.size;
	}
}

export class SubagentTypeRegistry {
	private readonly types = new Map<string, SubagentTypeSpec>();
	private cachedList: SubagentTypeSpec[] | undefined;

	constructor() {
		for (const preset of BUILTIN_SUBAGENT_PRESETS) {
			this.types.set(preset.name, preset);
		}
	}

	get(name: string): SubagentTypeSpec | undefined {
		return this.types.get(name);
	}

	list(): SubagentTypeSpec[] {
		this.cachedList ??= [...this.types.values()];
		return [...this.cachedList];
	}

	names(): string[] {
		return [...this.types.keys()];
	}

	registerDiscovered(specs: readonly SubagentTypeSpec[]): void {
		for (const spec of specs) {
			if (this.types.get(spec.name)?.builtIn) continue;
			this.types.set(spec.name, spec);
		}
		this.cachedList = undefined;
	}

	search(query: string, limit = 10): SubagentSearchMatch[] {
		return searchSubagentSpecs(this.list(), query, limit);
	}

	define(input: DefineSubagentInput): SubagentTypeSpec {
		const name = input.name.trim();
		if (!TYPE_NAME_RE.test(name)) {
			throw new Error(
				`Invalid subagent type name '${name}'. Use lowercase letters, digits, '-' or '_' (max 48 chars).`,
			);
		}
		if (this.types.get(name)?.builtIn) {
			throw new Error(`Cannot overwrite built-in subagent type '${name}'.`);
		}
		const description = input.description.trim();
		const systemPrompt = input.systemPrompt.trim();
		if (!description) throw new Error("Subagent description must be non-empty.");
		if (!systemPrompt) throw new Error("Subagent systemPrompt must be non-empty.");

		const spec: SubagentTypeSpec = {
			name,
			description,
			systemPrompt,
			enableWriteTools: input.enableWriteTools === true,
			enableMcpTools: input.enableMcpTools === true,
			enableSubagentTools: input.enableSubagentTools === true,
			...(input.defaultCaps ? { defaultCaps: input.defaultCaps } : {}),
			builtIn: false,
		};
		this.types.set(name, spec);
		this.cachedList = undefined;
		return spec;
	}
}
