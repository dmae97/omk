/** `/harness2`: show or forget what this machine refuses, and check the harness files of a workspace. */

import { resolve } from "node:path";
import { type PitfallEntry, pitfallLines } from "./pitfall-ledger.ts";
import { auditHarnessFiles } from "./workspace-audit.ts";

const USAGE = "Usage: /harness2 [status | audit [dir] | forget <name | all>]";

export interface Harness2CommandState {
	readonly logPath: string;
	readonly entries: () => readonly PitfallEntry[];
	/** Removes the facts about a program, about a whole tool, or `all`. Returns how many there were. */
	readonly forget: (name: string) => number;
}

function statusText(state: Harness2CommandState): string {
	const entries = state.entries();
	const lines = pitfallLines(
		entries,
		entries.map((entry) => entry.tool),
	);
	return [
		`Harness2 knows ${entries.length} environment ${entries.length === 1 ? "limit" : "limits"} (${state.logPath})`,
		...lines,
		"The model sees new ones from the next session, or after a compaction.",
	].join("\n");
}

function auditText(directory: string): string {
	const audit = auditHarnessFiles(directory);
	return [
		`${directory}: ${audit.alwaysOnChars} always-on characters (${audit.alwaysOnFiles.join(", ") || "no files"}), ${audit.skillCount} skills`,
		...audit.warnings.map((warning) => `- ${warning}`),
	].join("\n");
}

export interface Harness2Reply {
	readonly text: string;
	readonly level: "info" | "warning";
}

export function answerHarness2Command(args: string, cwd: string, state: Harness2CommandState): Harness2Reply {
	const [action = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const operand = rest.join(" ");
	if (action === "status") return { text: statusText(state), level: "info" };
	if (action === "audit") return { text: auditText(resolve(cwd, operand)), level: "info" };
	if (action === "forget" && operand) {
		const removed = state.forget(operand);
		return removed > 0
			? { text: `Forgot ${removed} for "${operand}".`, level: "info" }
			: { text: `Nothing known about "${operand}".`, level: "warning" };
	}
	return { text: USAGE, level: "warning" };
}
