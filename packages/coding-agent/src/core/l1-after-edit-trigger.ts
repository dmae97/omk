/**
 * L1 After-Edit Verification Trigger (arXiv:2610.34577).
 *
 * Opt-in (`OMK_L1_AFTER_EDIT=1` or `OMK_HARNESS_V32=1`). Automatically injects
 * lightweight language diagnostics and related-test hints once cumulative edits
 * reach 2 or changed lines exceed 40 across `edit`, `write`, `apply_patch`, and
 * `str_replace`. Registers zero handlers when disabled for G0 parity.
 */

import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import { resolveRelatedTestFiles } from "./goal-verify/autoconfig-two-stage.ts";
import { type CollectFileDiagnostics, collectFileDiagnostics, languageForFile } from "./tools/diagnostics-checkers.ts";

export const L1_AFTER_EDIT_ENV = "OMK_L1_AFTER_EDIT";
export const HARNESS_L1_TRIGGER_EVENT = "omk:harness:l1_after_edit";
export const DEFAULT_L1_EDIT_THRESHOLD = 2;
export const DEFAULT_L1_CHANGED_LINES_THRESHOLD = 40;
export const DEFAULT_L1_CHECK_TIMEOUT_MS = 10_000;

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch", "str_replace"]);

export function isL1AfterEditEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[L1_AFTER_EDIT_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_HARNESS_V32?.trim() === "1";
}

export interface L1AfterEditConfig {
	readonly editCountThreshold?: number;
	readonly changedLinesThreshold?: number;
	readonly timeoutMs?: number;
}

export interface L1TriggerDecision {
	readonly triggered: boolean;
	readonly reason?: "edit_count" | "changed_lines";
	readonly editCount: number;
	readonly changedLines: number;
	readonly touchedFiles: readonly string[];
}

export interface L1AfterEditSummary {
	readonly reason: "edit_count" | "changed_lines";
	readonly touchedFiles: readonly string[];
	readonly diagnosticCount: number;
	readonly diagnosticPreview: readonly string[];
	readonly relatedTests: readonly string[];
}

export function countChangedLinesFromToolInput(toolName: string, input: unknown): number {
	if (!input || typeof input !== "object") return 0;
	const rec = input as Record<string, unknown>;
	const lineCount = (value: unknown): number =>
		typeof value === "string" && value.length > 0 ? value.split("\n").length : 0;
	if (toolName === "write") return lineCount(rec.content);
	if (toolName === "str_replace") return Math.max(lineCount(rec.old_string), lineCount(rec.new_string));
	if (toolName === "apply_patch" && typeof rec.patch === "string") {
		return rec.patch
			.split("\n")
			.filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"))
			.length;
	}
	if (toolName === "edit") {
		if (Array.isArray(rec.edits)) {
			return rec.edits.reduce((acc, item) => {
				if (!item || typeof item !== "object") return acc;
				const e = item as Record<string, unknown>;
				return acc + Math.max(lineCount(e.oldText), lineCount(e.newText));
			}, 0);
		}
		return Math.max(lineCount(rec.oldText), lineCount(rec.newText));
	}
	return 0;
}

export function extractEditedPaths(toolName: string, input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const rec = input as Record<string, unknown>;
	if (toolName === "apply_patch" && typeof rec.patch === "string") {
		const paths = new Set<string>();
		for (const match of rec.patch.matchAll(/^\*\*\* (?:(?:Update|Add|Delete) File|Move to):\s*(.+)$/gm)) {
			const p = match[1]?.trim();
			if (p) paths.add(p);
		}
		return [...paths];
	}
	return typeof rec.path === "string" && rec.path.trim().length > 0 ? [rec.path.trim()] : [];
}

export class L1AfterEditTracker {
	private readonly editThreshold: number;
	private readonly linesThreshold: number;
	private editCount = 0;
	private changedLines = 0;
	private readonly touched = new Set<string>();

	constructor(config: L1AfterEditConfig = {}) {
		const rawEdit = config.editCountThreshold ?? DEFAULT_L1_EDIT_THRESHOLD;
		const rawLines = config.changedLinesThreshold ?? DEFAULT_L1_CHANGED_LINES_THRESHOLD;
		this.editThreshold = Number.isFinite(rawEdit) ? Math.max(1, Math.trunc(rawEdit)) : DEFAULT_L1_EDIT_THRESHOLD;
		this.linesThreshold = Number.isFinite(rawLines)
			? Math.max(1, Math.trunc(rawLines))
			: DEFAULT_L1_CHANGED_LINES_THRESHOLD;
	}

	recordEdit(paths: readonly string[], changedLines: number): L1TriggerDecision {
		this.editCount += 1;
		const delta = Number.isFinite(changedLines) ? Math.max(0, Math.trunc(changedLines)) : 0;
		this.changedLines += delta;
		for (const p of paths) this.touched.add(p);
		const touchedFiles = [...this.touched];
		if (this.changedLines > this.linesThreshold) {
			return {
				triggered: true,
				reason: "changed_lines",
				editCount: this.editCount,
				changedLines: this.changedLines,
				touchedFiles,
			};
		}
		if (this.editCount >= this.editThreshold) {
			return {
				triggered: true,
				reason: "edit_count",
				editCount: this.editCount,
				changedLines: this.changedLines,
				touchedFiles,
			};
		}
		return { triggered: false, editCount: this.editCount, changedLines: this.changedLines, touchedFiles };
	}

	reset(): void {
		this.editCount = 0;
		this.changedLines = 0;
		this.touched.clear();
	}
}

export interface L1AfterEditExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly config?: L1AfterEditConfig;
	readonly runDiagnostics?: CollectFileDiagnostics;
	readonly findRelatedTests?: (cwd: string, files: readonly string[]) => readonly string[];
}

function isOutsideRoot(relPath: string): boolean {
	return relPath === ".." || relPath.startsWith("../") || relPath.startsWith("..\\") || isAbsolute(relPath);
}

function confineWorkspacePath(
	rootDir: string,
	rootReal: string | undefined,
	rawPath: string,
): { readonly rel: string; readonly full: string } | undefined {
	if (!rawPath || rawPath.includes("\0")) return undefined;
	const full = resolve(rootDir, rawPath);
	const inside = relative(rootDir, full);
	if (!inside || isOutsideRoot(inside)) return undefined;
	if (rootReal !== undefined) {
		let cursor = full;
		while (cursor !== rootDir) {
			try {
				const st = lstatSync(cursor);
				if (st.isSymbolicLink()) {
					const resolvedLink = realpathSync(cursor);
					if (isOutsideRoot(relative(rootReal, resolvedLink))) return undefined;
					break;
				}
				const resolved = realpathSync(cursor);
				if (isOutsideRoot(relative(rootReal, resolved))) return undefined;
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
				const parent = dirname(cursor);
				if (parent === cursor) return undefined;
				cursor = parent;
			}
		}
	}
	return { rel: inside.replace(/\\/g, "/"), full };
}

export function createL1AfterEditExtension(options: L1AfterEditExtensionOptions = {}): ExtensionFactory {
	const env = options.env ?? process.env;
	return (omk: ExtensionAPI) => {
		if (!isL1AfterEditEnabled(env)) return;
		const tracker = new L1AfterEditTracker(options.config);
		const rawTimeout = options.config?.timeoutMs ?? DEFAULT_L1_CHECK_TIMEOUT_MS;
		const timeoutMs = Number.isFinite(rawTimeout)
			? Math.max(500, Math.trunc(rawTimeout))
			: DEFAULT_L1_CHECK_TIMEOUT_MS;
		const runDiagnostics = options.runDiagnostics ?? collectFileDiagnostics;
		const findTests = options.findRelatedTests ?? ((cwd, files) => resolveRelatedTestFiles(cwd, [...files]));
		const pendingCalls = new Map<string, { readonly paths: readonly string[]; readonly lines: number }>();

		omk.on("tool_call", (event) => {
			if (!EDIT_TOOLS.has(event.toolName)) return undefined;
			if (pendingCalls.size >= 256) {
				const oldest = pendingCalls.keys().next().value;
				if (oldest !== undefined) pendingCalls.delete(oldest);
			}
			pendingCalls.set(event.toolCallId, {
				paths: extractEditedPaths(event.toolName, event.input),
				lines: countChangedLinesFromToolInput(event.toolName, event.input),
			});
			return undefined;
		});

		omk.on("tool_result", async (event, ctx) => {
			const recorded = pendingCalls.get(event.toolCallId);
			pendingCalls.delete(event.toolCallId);
			if (!recorded || event.isError) return undefined;
			const decision = tracker.recordEdit(recorded.paths, recorded.lines);
			if (!decision.triggered || !decision.reason) return undefined;
			tracker.reset();

			const rootDir = resolve(ctx.cwd);
			let rootReal: string | undefined;
			try {
				rootReal = realpathSync(rootDir);
			} catch {
				rootReal = undefined;
			}
			const safeEntries: Array<{ readonly rel: string; readonly full: string }> = [];
			const seenRel = new Set<string>();
			for (const rawPath of decision.touchedFiles) {
				const confined = confineWorkspacePath(rootDir, rootReal, rawPath);
				if (!confined || seenRel.has(confined.rel)) continue;
				seenRel.add(confined.rel);
				safeEntries.push(confined);
			}
			const safeTouchedFiles = safeEntries.map((entry) => entry.rel);
			const preview: string[] = [];
			for (const entry of safeEntries.slice(0, 3)) {
				if (!languageForFile(entry.rel)) continue;
				const res = await runDiagnostics(ctx.cwd, entry.full, {
					timeoutMs,
					bypassCache: true,
				}).catch(() => ({ lines: [] }));
				for (const d of res.lines.slice(0, 5)) {
					preview.push(`${entry.rel}:${d.line}:${d.column} [${d.severity}] ${d.message}`);
				}
			}
			const relatedTests = safeTouchedFiles.length > 0 ? findTests(ctx.cwd, safeTouchedFiles).slice(0, 5) : [];
			const summary: L1AfterEditSummary = {
				reason: decision.reason,
				touchedFiles: safeTouchedFiles,
				diagnosticCount: preview.length,
				diagnosticPreview: preview,
				relatedTests,
			};
			omk.events.emit(HARNESS_L1_TRIGGER_EVENT, summary);
			omk.appendEntry("l1_after_edit_check", summary);
			const header =
				preview.length > 0
					? `[L1 after-edit check (${decision.reason}): ${preview.length} diagnostic(s)]\n${preview.join("\n")}`
					: `[L1 after-edit check (${decision.reason}): 0 new diagnostics]`;
			const testHint = relatedTests.length > 0 ? `\nRelated tests to verify: ${relatedTests.join(", ")}` : "";
			return { content: [...event.content, { type: "text" as const, text: `\n${header}${testHint}` }] };
		});
	};
}
