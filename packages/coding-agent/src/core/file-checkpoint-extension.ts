/**
 * Opt-in turn-level file checkpointing and `/rewind` command extension (`OMK_FILE_CHECKPOINTS=1`).
 *
 * Captures before/after snapshots around `edit` and `write` tool calls and exposes
 * `/rewind [list | diff <id> | restore <id> | clear]`. No-op when the flag is off.
 */

import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import { FileCheckpointStore, isFileCheckpointsEnabled, type TurnCheckpoint } from "./file-checkpoint-store.ts";
import { resolveToCwd } from "./tools/path-utils.ts";

const TRACKED_TOOLS = new Set(["edit", "write"]);

export interface FileCheckpointsExtensionOptions {
	readonly store?: FileCheckpointStore;
	readonly env?: NodeJS.ProcessEnv;
}

function extractPathArg(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const value = (input as { path?: unknown }).path;
	return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function formatCheckpointList(checkpoints: readonly TurnCheckpoint[]): string {
	if (checkpoints.length === 0) return "No file checkpoints recorded in this session.";
	return checkpoints
		.map((cp) => {
			const files = cp.changes.map((c) => c.relativePath).join(", ");
			const tag = cp.kind === "pre-rewind" ? " [backup]" : "";
			return `${cp.id} (turn ${cp.turn})${tag}: ${cp.changes.length} file(s) [${files}] — ${cp.label}`;
		})
		.join("\n");
}

export function createFileCheckpointsExtension(options: FileCheckpointsExtensionOptions = {}): ExtensionFactory {
	return (omk: ExtensionAPI): void => {
		const env = options.env ?? process.env;
		if (!isFileCheckpointsEnabled(env)) return;

		let store: FileCheckpointStore | undefined = options.store;
		const pendingPathByCallId = new Map<string, string>();
		const ensureStore = (cwd: string): FileCheckpointStore => {
			store ??= new FileCheckpointStore(cwd);
			return store;
		};

		omk.on("session_start", (_event, ctx) => {
			pendingPathByCallId.clear();
			if (!options.store) store = new FileCheckpointStore(ctx.cwd);
		});

		omk.on("before_agent_start", (event, ctx) => {
			pendingPathByCallId.clear();
			const label = "prompt" in event && typeof event.prompt === "string" ? event.prompt.split("\n")[0] : "";
			ensureStore(ctx.cwd).beginTurn(label);
		});

		omk.on("tool_call", (event, ctx) => {
			if (!TRACKED_TOOLS.has(event.toolName)) return;
			const rawPath = extractPathArg(event.input);
			if (!rawPath) return;
			const absPath = resolveToCwd(rawPath, ctx.cwd);
			if (ensureStore(ctx.cwd).captureBeforeWrite(absPath)) {
				pendingPathByCallId.set(event.toolCallId, absPath);
			}
		});

		omk.on("tool_execution_end", (event, ctx) => {
			const absPath = pendingPathByCallId.get(event.toolCallId);
			pendingPathByCallId.delete(event.toolCallId);
			if (!absPath || event.isError) return;
			ensureStore(ctx.cwd).captureAfterWrite(absPath);
		});

		omk.on("agent_settled", (_event, ctx) => {
			pendingPathByCallId.clear();
			ensureStore(ctx.cwd).commitTurn();
		});

		omk.registerCommand("rewind", {
			description: "Inspect or restore turn-level file checkpoints: list | diff <id> | restore <id> | clear",
			handler: async (args, ctx) => {
				const activeStore = ensureStore(ctx.cwd);
				const tokens = args.trim().split(/\s+/).filter(Boolean);
				const sub = tokens[0] ?? "list";
				const target = tokens[1];

				if (sub === "list") {
					ctx.ui.notify(formatCheckpointList(activeStore.list()), "info");
					return;
				}
				if (sub === "clear") {
					activeStore.clear();
					ctx.ui.notify("Cleared all session file checkpoints.", "info");
					return;
				}
				if (sub === "diff") {
					if (!target) {
						ctx.ui.notify("Usage: /rewind diff <checkpoint-id|turn>", "warning");
						return;
					}
					const patch = activeStore.diff(target);
					ctx.ui.notify(patch ?? `Checkpoint not found: ${target}`, patch ? "info" : "warning");
					return;
				}
				if (sub === "restore") {
					if (!target) {
						ctx.ui.notify("Usage: /rewind restore <checkpoint-id|turn>", "warning");
						return;
					}
					try {
						const res = activeStore.rewindTo(target);
						const summary = [
							`Rewound workspace to state before ${res.checkpointId}.`,
							`Restored: ${res.restored.length}, Deleted: ${res.deleted.length}, Skipped: ${res.skipped.length}.`,
							...(res.backupCheckpointId
								? [
										`Backup saved as ${res.backupCheckpointId} (use /rewind restore ${res.backupCheckpointId} to undo).`,
									]
								: []),
						].join(" ");
						ctx.ui.notify(summary, "info");
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					}
					return;
				}
				ctx.ui.notify("Usage: /rewind [list | diff <id> | restore <id> | clear]", "warning");
			},
		});
	};
}

export default createFileCheckpointsExtension();
