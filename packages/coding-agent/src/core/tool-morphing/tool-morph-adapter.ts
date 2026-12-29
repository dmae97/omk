import { chmod, copyFile, mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type CanonicalPatchIR, canonicalPatchTouchedHunks, type ModelMorphFamily } from "omk-protocol";
import { Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { normalizeToLF, stripBom } from "../tools/edit-diff.ts";
import { decodeForEdit, replaceInOriginal, replacementBetween } from "../tools/edit-original.ts";
import { withFileMutationQueue } from "../tools/file-mutation-queue.ts";
import { resolveToCwd } from "../tools/path-utils.ts";
import { assertWorkspaceWrite } from "../tools/workspace-write-guard.ts";
import { MORPH_DIALECT_SPECS } from "./model-family.ts";
import { applyCanonicalReplaceToText } from "./patch-apply.ts";
import { parseSearchReplaceFences, parseStrReplaceCall, parseV4aApplyPatch } from "./patch-translators.ts";

export const TOOL_MORPHING_ENV = "OMK_TOOL_MORPHING";
export const PARETO_HARNESS_ENV = "OMK_PARETO_HARNESS";

export function isToolMorphingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[TOOL_MORPHING_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env[PARETO_HARNESS_ENV]?.trim() === "1";
}

export interface AppliedPatchResult {
	readonly ir: CanonicalPatchIR;
	readonly touchedPaths: readonly string[];
	readonly touchedHunks: readonly string[];
	readonly stages: readonly string[];
}

export interface PatchExecutionOptions {
	readonly workspaceRoots?: readonly string[];
	readonly canWritePath?: (absolutePath: string) => boolean;
}

/** A file before the patch, or null when there was none. */
type Snapshot = { readonly bytes: Buffer; readonly mode: number } | null;

/** Any failure but a missing file ends the patch: what cannot be read cannot be restored. */
async function takeSnapshot(absolutePath: string): Promise<Snapshot> {
	try {
		return { bytes: await readFile(absolutePath), mode: (await stat(absolutePath)).mode };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function restoreSnapshot(absolutePath: string, snapshot: Snapshot): Promise<void> {
	if (snapshot === null) return unlink(absolutePath);
	await writeFile(absolutePath, snapshot.bytes);
	await chmod(absolutePath, snapshot.mode);
}

/**
 * Execute a validated CanonicalPatchIR atomically across all operations.
 * Always enforces workspace boundary (`workspaceRoots ?? [cwd]`) and rolls back
 * prior file mutations if a subsequent operation in the patch fails.
 */
export async function applyCanonicalPatchIR(
	cwd: string,
	ir: CanonicalPatchIR,
	options?: PatchExecutionOptions,
): Promise<AppliedPatchResult> {
	const effectiveRoots = options?.workspaceRoots ?? [cwd];
	const touchedPaths: string[] = [];
	const stages: string[] = [];
	const snapshots = new Map<string, Snapshot>();

	try {
		for (const op of ir.operations) {
			const absolutePath = resolveToCwd(op.path, cwd);
			assertWorkspaceWrite(effectiveRoots, op.kind === "create" ? "Write" : "Edit", op.path, absolutePath);
			if (options?.canWritePath && !options.canWritePath(absolutePath)) {
				throw new Error(`Patch blocked by active loadout policy: ${op.path}`);
			}
			await withFileMutationQueue(absolutePath, async () => {
				if (!snapshots.has(absolutePath)) snapshots.set(absolutePath, await takeSnapshot(absolutePath));
				if (op.kind === "create") {
					await mkdir(dirname(absolutePath), { recursive: true });
					await writeFile(absolutePath, op.content, "utf8");
					stages.push("create");
				} else if (op.kind === "delete") {
					await unlink(absolutePath);
					stages.push("delete");
				} else if (op.kind === "rename") {
					const destAbs = resolveToCwd(op.toPath, cwd);
					assertWorkspaceWrite(effectiveRoots, "Write", op.toPath, destAbs);
					if (options?.canWritePath && !options.canWritePath(destAbs)) {
						throw new Error(`Patch blocked by active loadout policy: ${op.toPath}`);
					}
					if (!snapshots.has(destAbs)) snapshots.set(destAbs, await takeSnapshot(destAbs));
					await mkdir(dirname(destAbs), { recursive: true });
					await copyFile(absolutePath, destAbs);
					await unlink(absolutePath);
					if (!touchedPaths.includes(op.toPath)) touchedPaths.push(op.toPath);
					stages.push("rename");
				} else {
					const { bom, text } = stripBom(decodeForEdit(await readFile(absolutePath), op.path));
					const normalized = normalizeToLF(text);
					const applied = applyCanonicalReplaceToText(normalized, op.oldText, op.newText, {
						anchorLine: op.anchorLine,
						fuzzyIndent: op.fuzzyIndent,
					});
					const replacement = replacementBetween(normalized, applied.nextContent);
					await writeFile(absolutePath, bom + replaceInOriginal(text, [replacement]), "utf8");
					stages.push(applied.stage);
				}
			});
			if (!touchedPaths.includes(op.path)) touchedPaths.push(op.path);
		}
	} catch (error) {
		for (const [absPath, previous] of [...snapshots.entries()].reverse()) {
			try {
				await restoreSnapshot(absPath, previous);
			} catch {
				// Best-effort rollback of already-mutated files.
			}
		}
		throw error;
	}

	return { ir, touchedPaths, touchedHunks: canonicalPatchTouchedHunks(ir), stages };
}

const applyPatchSchema = Type.Object(
	{
		patch: Type.String({
			description: "V4A patch text starting with '*** Begin Patch' and ending with '*** End Patch'.",
		}),
	},
	{ additionalProperties: false },
);

const strReplaceSchema = Type.Object(
	{
		path: Type.String({ description: "File path to modify." }),
		old_string: Type.String({ description: "Exact existing snippet to replace." }),
		new_string: Type.String({ description: "Replacement text." }),
		start_line: Type.Optional(Type.Integer({ minimum: 1, description: "Optional 1-based line anchor." })),
	},
	{ additionalProperties: false },
);

const searchReplaceSchema = Type.Object(
	{
		path: Type.String({ description: "File path to modify." }),
		patch: Type.String({
			description: "One or more <<<<<<< SEARCH / ======= / >>>>>>> REPLACE fenced replacement blocks.",
		}),
	},
	{ additionalProperties: false },
);

/** Build a model-family native edit ToolDefinition that lowers into CanonicalPatchIR at the adapter boundary. */
export function createMorphedEditToolDefinition(
	cwd: string,
	family: ModelMorphFamily,
	options?: PatchExecutionOptions,
): ToolDefinition {
	const spec = MORPH_DIALECT_SPECS[family];

	if (family === "codex") {
		return {
			name: spec.toolName,
			label: "apply_patch",
			description: "Apply a multi-file V4A patch (*** Begin Patch ... *** End Patch).",
			promptSnippet: spec.promptDirective,
			parameters: applyPatchSchema,
			async execute(_id, raw) {
				const { patch } = raw as { patch: string };
				const ir = parseV4aApplyPatch(patch);
				const applied = await applyCanonicalPatchIR(cwd, ir, options);
				return {
					content: [
						{
							type: "text",
							text: `Applied ${ir.operations.length} op(s) across ${applied.touchedPaths.join(", ")}.`,
						},
					],
					details: applied,
				};
			},
		} as ToolDefinition;
	}

	if (family === "claude-glm-kimi") {
		return {
			name: spec.toolName,
			label: "str_replace",
			description: "Replace an exact string in a file, optionally anchored by start_line.",
			promptSnippet: spec.promptDirective,
			parameters: strReplaceSchema,
			async execute(_id, raw) {
				const input = raw as { path: string; old_string: string; new_string: string; start_line?: number };
				const ir = parseStrReplaceCall(input);
				const applied = await applyCanonicalPatchIR(cwd, ir, options);
				return {
					content: [{ type: "text", text: `Replaced snippet in ${input.path} (${applied.stages.join(", ")}).` }],
					details: applied,
				};
			},
		} as ToolDefinition;
	}

	return {
		name: spec.toolName,
		label: "edit",
		description: "Edit a file using <<<<<<< SEARCH / ======= / >>>>>>> REPLACE blocks with fuzzy indentation repair.",
		promptSnippet: spec.promptDirective,
		parameters: searchReplaceSchema,
		async execute(_id, raw) {
			const input = raw as { path: string; patch: string };
			const ir = parseSearchReplaceFences(input.path, input.patch);
			const applied = await applyCanonicalPatchIR(cwd, ir, options);
			return {
				content: [
					{ type: "text", text: `Applied ${ir.operations.length} SEARCH/REPLACE block(s) to ${input.path}.` },
				],
				details: applied,
			};
		},
	} as ToolDefinition;
}
