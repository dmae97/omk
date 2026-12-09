/**
 * File-edit oscillation and thrashing detector (`OMK_EDIT_OSCILLATION_GUARD=1`).
 *
 * Tracks per-file content SHA-256 history to flag revert cycles (`A -> B -> A` or longer)
 * and repeated mutations paired with intervening tool errors without blocking edits.
 */

export const EDIT_OSCILLATION_GUARD_ENV = "OMK_EDIT_OSCILLATION_GUARD";
export const DEFAULT_EDIT_THRASH_MUTATIONS = 5;
export const DEFAULT_EDIT_THRASH_ERRORS = 2;
export const DEFAULT_EDIT_THRASH_RESTEER_EVERY = 3;
export const MAX_TRACKED_FILES = 256;
export const MAX_DIGESTS_PER_FILE = 16;

export type EditOscillationDetection =
	| {
			readonly kind: "revert_oscillation";
			readonly filePath: string;
			readonly cycleLength: number;
			readonly editCount: number;
	  }
	| {
			readonly kind: "file_thrash";
			readonly filePath: string;
			readonly editCount: number;
			readonly errorCount: number;
	  };

export interface EditOscillationGuardOptions {
	readonly thrashMutations?: number;
	readonly thrashErrors?: number;
	readonly resteerEvery?: number;
	readonly maxFiles?: number;
	readonly maxDigestsPerFile?: number;
}

interface TrackedFileState {
	displayPath: string;
	readonly digests: string[];
	editCount: number;
	errorCount: number;
	lastThrashSteerAt: number;
}

export function isEditOscillationGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[EDIT_OSCILLATION_GUARD_ENV]?.trim() === "1";
}

export function formatEditOscillationSteer(
	detection: EditOscillationDetection,
	options: { readonly fileCheckpointsEnabled?: boolean } = {},
): string {
	const rewindHint = options.fileCheckpointsEnabled
		? " Use /rewind list to inspect or restore an earlier checkpoint."
		: "";
	if (detection.kind === "revert_oscillation") {
		return `Edit oscillation detected on ${detection.filePath}: reverted to a prior file state (cycle length ${detection.cycleLength}, ${detection.editCount} edits). Stop alternating patches, inspect the root cause, and try a materially different fix.${rewindHint}`;
	}
	return `Repeated edit thrashing detected on ${detection.filePath} (${detection.editCount} edits across ${detection.errorCount} tool errors). Pause editing, diagnose the failing assumption, and verify before patching again.${rewindHint}`;
}

export class EditOscillationGuard {
	private readonly thrashMutations: number;
	private readonly thrashErrors: number;
	private readonly resteerEvery: number;
	private readonly maxFiles: number;
	private readonly maxDigestsPerFile: number;
	private readonly files = new Map<string, TrackedFileState>();

	constructor(options: EditOscillationGuardOptions = {}) {
		this.thrashMutations = Math.max(2, Math.trunc(options.thrashMutations ?? DEFAULT_EDIT_THRASH_MUTATIONS));
		this.thrashErrors = Math.max(1, Math.trunc(options.thrashErrors ?? DEFAULT_EDIT_THRASH_ERRORS));
		this.resteerEvery = Math.max(1, Math.trunc(options.resteerEvery ?? DEFAULT_EDIT_THRASH_RESTEER_EVERY));
		this.maxFiles = Math.max(1, Math.trunc(options.maxFiles ?? MAX_TRACKED_FILES));
		this.maxDigestsPerFile = Math.max(2, Math.trunc(options.maxDigestsPerFile ?? MAX_DIGESTS_PER_FILE));
	}

	get trackedFileCount(): number {
		return this.files.size;
	}

	has(canonicalPath: string): boolean {
		return this.files.has(canonicalPath);
	}

	/** Seed the pre-edit baseline digest for an untracked file so `orig -> B -> orig` is caught on the revert. */
	seed(canonicalPath: string, displayPath: string, contentSha256: string): void {
		if (this.files.has(canonicalPath)) return;
		this.touchEntry(canonicalPath, {
			displayPath,
			digests: [contentSha256],
			editCount: 0,
			errorCount: 0,
			lastThrashSteerAt: 0,
		});
	}

	recordToolError(): void {
		for (const entry of this.files.values()) {
			if (entry.editCount > 0) entry.errorCount += 1;
		}
	}

	recordMutation(
		canonicalPath: string,
		displayPath: string,
		contentSha256: string,
	): EditOscillationDetection | undefined {
		const existing = this.files.get(canonicalPath);
		if (!existing) {
			this.touchEntry(canonicalPath, {
				displayPath,
				digests: [contentSha256],
				editCount: 1,
				errorCount: 0,
				lastThrashSteerAt: 0,
			});
			return undefined;
		}

		existing.displayPath = displayPath;
		this.touchEntry(canonicalPath, existing);

		const latest = existing.digests[existing.digests.length - 1];
		if (latest === contentSha256) return undefined;

		existing.editCount += 1;
		const prevIdx = existing.digests.lastIndexOf(contentSha256);
		if (prevIdx >= 0) {
			const cycleLength = existing.digests.length - prevIdx;
			this.appendDigest(existing.digests, contentSha256);
			return {
				kind: "revert_oscillation",
				filePath: displayPath,
				cycleLength,
				editCount: existing.editCount,
			};
		}

		this.appendDigest(existing.digests, contentSha256);
		if (
			existing.editCount >= this.thrashMutations &&
			existing.errorCount >= this.thrashErrors &&
			(existing.lastThrashSteerAt === 0 || existing.editCount - existing.lastThrashSteerAt >= this.resteerEvery)
		) {
			existing.lastThrashSteerAt = existing.editCount;
			return {
				kind: "file_thrash",
				filePath: displayPath,
				editCount: existing.editCount,
				errorCount: existing.errorCount,
			};
		}

		return undefined;
	}

	reset(): void {
		this.files.clear();
	}

	private appendDigest(digests: string[], sha256: string): void {
		digests.push(sha256);
		if (digests.length > this.maxDigestsPerFile) {
			digests.splice(0, digests.length - this.maxDigestsPerFile);
		}
	}

	private touchEntry(canonicalPath: string, entry: TrackedFileState): void {
		this.files.delete(canonicalPath);
		this.files.set(canonicalPath, entry);
		while (this.files.size > this.maxFiles) {
			const oldest = this.files.keys().next().value;
			if (oldest === undefined) break;
			this.files.delete(oldest);
		}
	}
}
