import { isAbsolute, relative } from "node:path";

export const FILE_CHECKPOINTS_ENV = "OMK_FILE_CHECKPOINTS";
export const DEFAULT_MAX_CHECKPOINTS = 50;
export const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024;

export type FileSnapshotState =
	| { readonly existed: true; readonly sha256: string; readonly size: number; readonly mode: number }
	| { readonly existed: false };

export interface FileCheckpointChange {
	readonly absolutePath: string;
	readonly relativePath: string;
	readonly before: FileSnapshotState;
	readonly after: FileSnapshotState;
}

export interface TurnCheckpoint {
	readonly id: string;
	readonly turn: number;
	readonly timestamp: number;
	readonly label: string;
	readonly kind: "turn" | "pre-rewind";
	readonly changes: readonly FileCheckpointChange[];
}

export interface RewindSkip {
	readonly path: string;
	readonly reason: string;
}

export interface RewindResult {
	readonly checkpointId: string;
	readonly backupCheckpointId?: string;
	readonly restored: readonly string[];
	readonly deleted: readonly string[];
	readonly skipped: readonly RewindSkip[];
}

export interface FileCheckpointStoreOptions {
	readonly maxCheckpoints?: number;
	readonly maxFileBytes?: number;
	readonly now?: () => number;
}

export function isFileCheckpointsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[FILE_CHECKPOINTS_ENV]?.trim() === "1";
}

export function isInsideCanonicalRoot(canonicalRoot: string, candidate: string): boolean {
	if (candidate === canonicalRoot) return true;
	const rel = relative(canonicalRoot, candidate);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function sameFileSnapshot(a: FileSnapshotState, b: FileSnapshotState): boolean {
	if (!a.existed && !b.existed) return true;
	if (!a.existed || !b.existed) return false;
	return a.sha256 === b.sha256;
}
