/**
 * Opt-in Harness2 extension (`OMK_HARNESS2=1`): remembers what this machine refuses or lacks, so the
 * next session does not spend a request finding out again.
 *
 * Token rules. Nothing known means no prompt change at all. The note is computed once per session and
 * then repeated byte for byte, because the conversation is cached behind the system prompt and any
 * change there makes the provider read the whole history again. A compaction throws that cache away,
 * so it is the one moment when a new note is free.
 */

import type { AssistantMessage, ToolResultMessage } from "omk-ai";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionFactory } from "../extensions/types.ts";
import { answerHarness2Command } from "./harness2-command.ts";
import { foldPitfallEvents, type PitfallEntry, type PitfallEvent, renderPitfallNote } from "./pitfall-ledger.ts";
import { PitfallStore } from "./pitfall-store.ts";
import { observeToolResult, type PitfallObservation, subjectsThatWork } from "./tool-pitfall.ts";

export const HARNESS2_ENV = "OMK_HARNESS2";

const MAX_REFUSED_TARGETS = 16;

export function isHarness2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[HARNESS2_ENV]?.trim() === "1";
}

export interface Harness2ExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly agentDir?: string;
	readonly now?: () => number;
}

function textOf(result: ToolResultMessage): string {
	return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function targetOf(input: Record<string, unknown>): string | undefined {
	const target = input.path ?? input.file_path;
	return typeof target === "string" ? target : undefined;
}

export function createHarness2Extension(options: Harness2ExtensionOptions = {}): ExtensionFactory {
	const env = options.env ?? process.env;
	return (omk: ExtensionAPI): void => {
		if (!isHarness2Enabled(env)) return;
		// wall-clock: events are compared across processes and days
		const now = options.now ?? Date.now;
		const store = new PitfallStore(options.agentDir ?? getAgentDir());
		let known: PitfallEntry[] | undefined;
		let unsaved: PitfallEvent[] = [];
		let note: string | undefined;
		let historyIsUncached = false;
		/** Targets a root-bound tool refused, to notice which other tool can open them. */
		const refusedTargets = new Map<string, string>();

		const entries = (): PitfallEntry[] => {
			known ??= store.load(now());
			return known;
		};
		const record = (observations: readonly PitfallObservation[]): void => {
			if (observations.length === 0) return;
			const events = observations.map((observation) => ({ at: now(), ...observation }));
			const before = entries().map(
				({ lastSeen, ...entry }): PitfallEvent => ({ at: lastSeen, kind: "failed", ...entry }),
			);
			known = foldPitfallEvents([...before, ...events], now());
			unsaved.push(...events);
		};
		const save = (): void => {
			store.append(unsaved);
			unsaved = [];
		};

		const observe = (toolName: string, input: Record<string, unknown>, result: ToolResultMessage): void => {
			const text = textOf(result);
			const failures = observeToolResult({ toolName, input, text, isError: result.isError });
			record(failures);
			const target = targetOf(input);
			if (target && failures.some((failure) => failure.kind === "failed" && failure.reason === "outside-root")) {
				if (refusedTargets.size >= MAX_REFUSED_TARGETS) refusedTargets.clear();
				refusedTargets.set(target, toolName);
			}
			if (result.isError) return;
			const refusedBy = target === undefined ? undefined : refusedTargets.get(target);
			if (target && refusedBy && refusedBy !== toolName) {
				refusedTargets.delete(target);
				record([{ kind: "failed", tool: refusedBy, reason: "outside-root", subject: "", instead: toolName }]);
			}
			if (typeof input.command !== "string") return;
			const failedNow = new Set(failures.map((failure) => failure.subject));
			const subjects = entries().flatMap((entry) => (entry.tool === toolName ? [entry.subject] : []));
			record(
				subjectsThatWork(input.command, subjects)
					.filter((subject) => !failedNow.has(subject))
					.map((subject) => ({ kind: "works", tool: toolName, subject })),
			);
		};

		omk.on("session_start", () => {
			known = undefined;
			note = undefined;
			refusedTargets.clear();
		});
		omk.on("session_compact", () => {
			historyIsUncached = true;
		});
		omk.on("turn_start", () => {
			// This request carries the old note and caches the compacted history behind it.
			historyIsUncached = false;
		});
		omk.on("before_agent_start", (event) => {
			if (note === undefined || historyIsUncached) note = renderPitfallNote(entries(), omk.getActiveTools());
			return note ? { systemPrompt: `${event.systemPrompt}\n\n${note}` } : undefined;
		});
		// One event holds the calls and their results, including calls another extension blocked.
		omk.on("turn_end", (event) => {
			const { content } = event.message as AssistantMessage;
			for (const result of event.toolResults) {
				const call = content.find((block) => block.type === "toolCall" && block.id === result.toolCallId);
				if (call?.type === "toolCall") observe(call.name, call.arguments, result);
			}
		});
		omk.on("agent_settled", save);
		omk.on("session_shutdown", save);
		omk.registerCommand("harness2", {
			description:
				"Show or forget what this machine refuses: /harness2 [status | audit [dir] | forget <name | all>]",
			handler: async (args, ctx) => {
				const forget = (name: string): number => {
					const gone = entries().filter((entry) => [entry.subject, entry.tool, "all"].includes(name));
					record(gone.map((entry) => ({ kind: "works", tool: entry.tool, subject: entry.subject })));
					save();
					return gone.length;
				};
				const reply = answerHarness2Command(args, ctx.cwd, { logPath: store.path, entries, forget });
				ctx.ui.notify(reply.text, reply.level);
			},
		});
	};
}
