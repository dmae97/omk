/**
 * Opt-in file-edit oscillation and thrashing steer extension (`OMK_EDIT_OSCILLATION_GUARD=1`).
 *
 * Captures pre-edit baseline digests for `edit` and `write` calls, hashes post-write bytes,
 * and emits a non-blocking steer message when a file reverts to a prior state or thrashes
 * across tool errors. No-op when the flag is off.
 */

import { lstatSync, readFileSync } from "node:fs";
import {
	EditOscillationGuard,
	formatEditOscillationSteer,
	isEditOscillationGuardEnabled,
} from "./edit-oscillation-guard.ts";
import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import { isFileCheckpointsEnabled } from "./file-checkpoint-types.ts";
import { sha256Bytes } from "./tools/file-read-ledger.ts";
import { resolveToCwd } from "./tools/path-utils.ts";
import { canonicalizeForWrite } from "./tools/workspace-write-guard.ts";

export const DEFAULT_OSCILLATION_MAX_FILE_BYTES = 2 * 1024 * 1024;

const TRACKED_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
const MAX_PENDING_CALLS = 256;

export interface EditOscillationExtensionOptions {
	readonly guard?: EditOscillationGuard;
	readonly env?: NodeJS.ProcessEnv;
	readonly maxFileBytes?: number;
}

interface PendingMutation {
	readonly canonicalPath: string;
	readonly displayPath: string;
	readonly initialSha256?: string;
}

function extractPathArg(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const value = (input as { path?: unknown }).path;
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readBoundedSha256(filePath: string, maxFileBytes: number): string | undefined {
	try {
		const stats = lstatSync(filePath);
		if (!stats.isFile() || stats.size > maxFileBytes) return undefined;
		return sha256Bytes(readFileSync(filePath)).sha256;
	} catch {
		return undefined;
	}
}

export function createEditOscillationExtension(options: EditOscillationExtensionOptions = {}): ExtensionFactory {
	return (omk: ExtensionAPI): void => {
		const env = options.env ?? process.env;
		if (!isEditOscillationGuardEnabled(env)) return;

		const guard = options.guard ?? new EditOscillationGuard();
		const maxFileBytes = Math.max(1, Math.trunc(options.maxFileBytes ?? DEFAULT_OSCILLATION_MAX_FILE_BYTES));
		const pendingByCallId = new Map<string, PendingMutation>();

		const reset = (): void => {
			pendingByCallId.clear();
			guard.reset();
		};

		omk.on("session_start", reset);
		omk.on("input", (event) => {
			if (event.source !== "extension") reset();
		});

		omk.on("tool_call", (event, ctx) => {
			if (!TRACKED_TOOLS.has(event.toolName)) return undefined;
			const displayPath = extractPathArg(event.input);
			if (!displayPath) return undefined;
			const cwd = ctx?.cwd ?? process.cwd();
			const canonicalPath = canonicalizeForWrite(resolveToCwd(displayPath, cwd));
			const initialSha256 = guard.has(canonicalPath) ? undefined : readBoundedSha256(canonicalPath, maxFileBytes);
			pendingByCallId.set(event.toolCallId, { canonicalPath, displayPath, initialSha256 });
			if (pendingByCallId.size > MAX_PENDING_CALLS) {
				const oldest = pendingByCallId.keys().next().value;
				if (oldest !== undefined) pendingByCallId.delete(oldest);
			}
			return undefined;
		});

		omk.on("tool_result", (event) => {
			const pending = pendingByCallId.get(event.toolCallId);
			pendingByCallId.delete(event.toolCallId);
			if (event.isError) {
				guard.recordToolError();
				return undefined;
			}
			if (!pending) return undefined;

			const postSha256 = readBoundedSha256(pending.canonicalPath, maxFileBytes);
			if (!postSha256) return undefined;
			if (pending.initialSha256 !== undefined) {
				if (pending.initialSha256 === postSha256 && !guard.has(pending.canonicalPath)) return undefined;
				guard.seed(pending.canonicalPath, pending.displayPath, pending.initialSha256);
			}

			const detection = guard.recordMutation(pending.canonicalPath, pending.displayPath, postSha256);
			if (!detection) return undefined;

			omk.sendMessage({
				customType: "edit-oscillation",
				content: formatEditOscillationSteer(detection, {
					fileCheckpointsEnabled: isFileCheckpointsEnabled(env),
				}),
				display: true,
				details: detection,
			});
			return undefined;
		});
	};
}

export default createEditOscillationExtension();
