/** Folds observations into the facts that hold now, and renders them for the system prompt. */

import { PITFALL_REASONS, type PitfallObservation, type PitfallReason, type ToolPitfall } from "./tool-pitfall.ts";

export type PitfallEvent = PitfallObservation & {
	/** Wall clock, because events outlive the process. */
	readonly at: number;
	/** Repeats folded into this event when the log was rewritten. */
	readonly count?: number;
};

export interface PitfallEntry extends ToolPitfall {
	readonly count: number;
	readonly lastSeen: number;
	/** Another tool that succeeded on the same target. */
	readonly instead?: string;
}

/** Machines change. A limit nobody has hit for a month is no longer worth prompt space. */
export const PITFALL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;
const MAX_SUBJECTS_PER_LINE = 10;
const MAX_LINES = 12;

const entryKey = (fact: ToolPitfall): string => `${fact.tool} ${fact.reason} ${fact.subject}`;

export function foldPitfallEvents(events: Iterable<PitfallEvent>, now: number): PitfallEntry[] {
	const entries = new Map<string, PitfallEntry>();
	for (const event of events) {
		if (event.kind === "works") {
			for (const [key, entry] of entries) {
				if (entry.tool === event.tool && entry.subject === event.subject) entries.delete(key);
			}
			continue;
		}
		const { tool, reason, subject } = event;
		const known = entries.get(entryKey(event));
		const instead = event.instead ?? known?.instead;
		entries.set(entryKey(event), {
			tool,
			reason,
			subject,
			count: (known?.count ?? 0) + (event.count ?? 1),
			lastSeen: Math.max(known?.lastSeen ?? 0, event.at),
			...(instead ? { instead } : {}),
		});
	}
	return [...entries.values()]
		.filter((entry) => now - entry.lastSeen <= PITFALL_MAX_AGE_MS)
		.sort((left, right) => right.lastSeen - left.lastSeen)
		.slice(0, MAX_ENTRIES);
}

const LINE_FOR_REASON: Readonly<Record<PitfallReason, (subjects: string, instead: string | undefined) => string>> = {
	refused: (subjects) => `allowlist refuses: ${subjects}`,
	"not-installed": (subjects) => `not installed: ${subjects}`,
	"outside-root": (_subjects, instead) => `cannot leave the project root${instead ? `; ${instead} can` : ""}`,
	"variable-program": () => "runs no program named by a variable",
	redirect: () => "writes no file through a redirect",
	"long-command": (subjects) => `accepts no command above ${subjects} bytes`,
};

const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** One line per tool and reason. The text depends on the facts only, never on the order they were learned in. */
export function pitfallLines(entries: readonly PitfallEntry[], activeTools: readonly string[]): string[] {
	const tools = [...new Set(entries.map((entry) => entry.tool))].filter((tool) => activeTools.includes(tool));
	return tools.sort(byText).flatMap((tool) =>
		PITFALL_REASONS.flatMap((reason) => {
			const group = entries
				.filter((entry) => entry.tool === tool && entry.reason === reason)
				.sort((left, right) => right.count - left.count || byText(left.subject, right.subject));
			if (group.length === 0) return [];
			const subjects = group.slice(0, MAX_SUBJECTS_PER_LINE).map((entry) => entry.subject);
			const instead = group[0].instead;
			const usable = instead && activeTools.includes(instead) ? instead : undefined;
			return [`- ${tool}: ${LINE_FOR_REASON[reason](subjects.join(", "), usable)}`];
		}),
	);
}

/** The note for the system prompt, or an empty string when the session has nothing to avoid. */
export function renderPitfallNote(entries: readonly PitfallEntry[], activeTools: readonly string[]): string {
	const lines = pitfallLines(entries, activeTools).slice(0, MAX_LINES);
	if (lines.length === 0) return "";
	return [
		"<environment_limits>",
		"Seen on this machine in earlier sessions. Avoid these unless you know they changed.",
		...lines,
		"</environment_limits>",
	].join("\n");
}
