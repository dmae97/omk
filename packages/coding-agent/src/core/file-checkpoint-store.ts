/**
 * Turn-level workspace file checkpoints and lossless rewind (`OMK_FILE_CHECKPOINTS=1`).
 *
 * Uses a content-addressed snapshot store so checkpoints work in both Git and non-Git
 * directories without ever mutating `.git/index`, branches, or concurrent sessions' staging.
 * Every rewind automatically records a `pre-rewind` backup checkpoint first (redo-safe).
 */

import { hash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import {
	DEFAULT_MAX_CHECKPOINTS,
	type FileCheckpointChange,
	type FileCheckpointStoreOptions,
	type FileSnapshotState,
	isInsideCanonicalRoot,
	MAX_SNAPSHOT_FILE_BYTES,
	type RewindResult,
	type RewindSkip,
	sameFileSnapshot,
	type TurnCheckpoint,
} from "./file-checkpoint-types.ts";
import { generateUnifiedPatch } from "./tools/edit-diff.ts";
import { canonicalizeForWrite } from "./tools/workspace-write-guard.ts";

export * from "./file-checkpoint-types.ts";

interface PendingFileCapture {
	readonly absolutePath: string;
	readonly relativePath: string;
	readonly before: FileSnapshotState;
	after: FileSnapshotState;
}

export class FileCheckpointStore {
	private readonly canonicalRoot: string;
	private readonly maxCheckpoints: number;
	private readonly maxFileBytes: number;
	private readonly now: () => number;
	private readonly blobs = new Map<string, Buffer>();
	private readonly checkpoints: TurnCheckpoint[] = [];
	private turnCounter = 0;
	private seqCounter = 0;
	private activeTurn: {
		readonly turn: number;
		readonly label: string;
		readonly pending: Map<string, PendingFileCapture>;
	} | null = null;

	constructor(workspaceRoot: string, options: FileCheckpointStoreOptions = {}) {
		this.canonicalRoot = canonicalizeForWrite(resolve(workspaceRoot));
		this.maxCheckpoints = Math.max(1, Math.trunc(options.maxCheckpoints ?? DEFAULT_MAX_CHECKPOINTS));
		this.maxFileBytes = Math.max(1024, Math.trunc(options.maxFileBytes ?? MAX_SNAPSHOT_FILE_BYTES));
		this.now = options.now ?? Date.now;
	}

	beginTurn(label = ""): void {
		this.turnCounter += 1;
		this.activeTurn = {
			turn: this.turnCounter,
			label: label.trim().slice(0, 120) || `turn-${this.turnCounter}`,
			pending: new Map(),
		};
	}

	captureBeforeWrite(filePath: string): boolean {
		if (!this.activeTurn) this.beginTurn();
		const turn = this.activeTurn;
		if (!turn) return false;
		const canonical = canonicalizeForWrite(filePath);
		if (!isInsideCanonicalRoot(this.canonicalRoot, canonical)) return false;
		if (turn.pending.has(canonical)) return true;
		const state = this.snapshotDisk(canonical);
		if (!state) return false;
		turn.pending.set(canonical, {
			absolutePath: canonical,
			relativePath: relative(this.canonicalRoot, canonical),
			before: state,
			after: state,
		});
		return true;
	}

	captureAfterWrite(filePath: string): boolean {
		const turn = this.activeTurn;
		if (!turn) return false;
		const canonical = canonicalizeForWrite(filePath);
		if (!isInsideCanonicalRoot(this.canonicalRoot, canonical)) return false;
		const entry = turn.pending.get(canonical);
		if (!entry) return false;
		const state = this.snapshotDisk(canonical);
		if (!state) return false;
		entry.after = state;
		return true;
	}

	commitTurn(): TurnCheckpoint | undefined {
		const turn = this.activeTurn;
		this.activeTurn = null;
		if (!turn || turn.pending.size === 0) return undefined;
		const changes: FileCheckpointChange[] = [];
		for (const item of turn.pending.values()) {
			if (sameFileSnapshot(item.before, item.after)) continue;
			changes.push({
				absolutePath: item.absolutePath,
				relativePath: item.relativePath,
				before: item.before,
				after: item.after,
			});
		}
		if (changes.length === 0) return undefined;
		return this.pushCheckpoint({
			id: `cp-${++this.seqCounter}`,
			turn: turn.turn,
			timestamp: this.now(),
			label: turn.label,
			kind: "turn",
			changes,
		});
	}

	list(): readonly TurnCheckpoint[] {
		return [...this.checkpoints];
	}

	clear(): void {
		this.activeTurn = null;
		this.checkpoints.length = 0;
		this.blobs.clear();
	}

	getBlob(sha256: string): Buffer | undefined {
		return this.blobs.get(sha256);
	}

	/** Render unified patches for all file changes captured in a checkpoint. */
	diff(idOrTurn: string): string | undefined {
		const target = this.findCheckpoint(idOrTurn);
		if (!target) return undefined;
		const parts: string[] = [];
		for (const change of target.changes) {
			const beforeText = change.before.existed
				? (this.blobs.get(change.before.sha256)?.toString("utf-8") ?? "")
				: "";
			const afterText = change.after.existed ? (this.blobs.get(change.after.sha256)?.toString("utf-8") ?? "") : "";
			parts.push(generateUnifiedPatch(change.relativePath, beforeText, afterText));
		}
		return parts.join("\n");
	}

	/**
	 * Restore workspace files to their state immediately BEFORE `idOrTurn`.
	 * Automatically creates a `pre-rewind` backup checkpoint first so the rewind can be undone.
	 */
	rewindTo(idOrTurn: string): RewindResult {
		const targetIndex = this.findCheckpointIndex(idOrTurn);
		if (targetIndex < 0) {
			throw new Error(`Checkpoint not found: ${idOrTurn}`);
		}
		const target = this.checkpoints[targetIndex];
		const restoreTargets = new Map<
			string,
			{ readonly relativePath: string; readonly targetState: FileSnapshotState }
		>();
		for (let i = this.checkpoints.length - 1; i >= targetIndex; i--) {
			for (const change of this.checkpoints[i].changes) {
				restoreTargets.set(change.absolutePath, { relativePath: change.relativePath, targetState: change.before });
			}
		}
		const backupChanges: FileCheckpointChange[] = [];
		const restored: string[] = [];
		const deleted: string[] = [];
		const skipped: RewindSkip[] = [];
		for (const [absPath, info] of restoreTargets) {
			if (!isInsideCanonicalRoot(this.canonicalRoot, canonicalizeForWrite(absPath))) {
				skipped.push({ path: info.relativePath, reason: "outside workspace root" });
				continue;
			}
			const current = this.snapshotDisk(absPath);
			if (!current) {
				skipped.push({ path: info.relativePath, reason: "current file exceeds snapshot size limit" });
				continue;
			}
			if (sameFileSnapshot(current, info.targetState)) continue;
			if (info.targetState.existed) {
				const payload = this.blobs.get(info.targetState.sha256);
				if (!payload) {
					skipped.push({ path: info.relativePath, reason: "snapshot blob unavailable" });
					continue;
				}
				mkdirSync(dirname(absPath), { recursive: true });
				writeFileSync(absPath, payload);
				try {
					chmodSync(absPath, info.targetState.mode);
				} catch {}
				restored.push(info.relativePath);
			} else {
				rmSync(absPath, { force: true });
				deleted.push(info.relativePath);
			}
			backupChanges.push({
				absolutePath: absPath,
				relativePath: info.relativePath,
				before: current,
				after: info.targetState,
			});
		}
		const backupCheckpointId =
			backupChanges.length > 0
				? this.pushCheckpoint({
						id: `cp-${++this.seqCounter}`,
						turn: ++this.turnCounter,
						timestamp: this.now(),
						label: `pre-rewind before ${target.id}`,
						kind: "pre-rewind",
						changes: backupChanges,
					}).id
				: undefined;
		return { checkpointId: target.id, backupCheckpointId, restored, deleted, skipped };
	}

	private findCheckpoint(idOrTurn: string): TurnCheckpoint | undefined {
		const index = this.findCheckpointIndex(idOrTurn);
		return index >= 0 ? this.checkpoints[index] : undefined;
	}

	private findCheckpointIndex(idOrTurn: string): number {
		const trimmed = idOrTurn.trim();
		const byId = this.checkpoints.findIndex((cp) => cp.id === trimmed);
		if (byId >= 0) return byId;
		const parsedTurn = Number.parseInt(trimmed, 10);
		if (Number.isInteger(parsedTurn) && String(parsedTurn) === trimmed) {
			for (let i = this.checkpoints.length - 1; i >= 0; i--) {
				if (this.checkpoints[i].turn === parsedTurn) return i;
			}
		}
		return -1;
	}

	private snapshotDisk(canonicalPath: string): FileSnapshotState | undefined {
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(canonicalPath);
		} catch {
			return { existed: false };
		}
		if (!stats.isFile() || stats.size > this.maxFileBytes) return undefined;
		const data = readFileSync(canonicalPath);
		const sha256 = hash("sha256", data);
		if (!this.blobs.has(sha256)) this.blobs.set(sha256, data);
		return { existed: true, sha256, size: data.byteLength, mode: stats.mode & 0o777 };
	}

	private pushCheckpoint(checkpoint: TurnCheckpoint): TurnCheckpoint {
		this.checkpoints.push(checkpoint);
		while (this.checkpoints.length > this.maxCheckpoints) {
			this.checkpoints.shift();
		}
		this.gcBlobs();
		return checkpoint;
	}

	private gcBlobs(): void {
		const referenced = new Set<string>();
		const mark = (c: { before: FileSnapshotState; after: FileSnapshotState }) => {
			if (c.before.existed) referenced.add(c.before.sha256);
			if (c.after.existed) referenced.add(c.after.sha256);
		};
		for (const cp of this.checkpoints) for (const change of cp.changes) mark(change);
		if (this.activeTurn) for (const item of this.activeTurn.pending.values()) mark(item);
		for (const sha of this.blobs.keys()) if (!referenced.has(sha)) this.blobs.delete(sha);
	}
}
