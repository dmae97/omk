import type { SessionEntry } from "../session-manager.ts";
import { type CompactionSettings, hasNothingToSummarize, prepareCompaction } from "./compaction.ts";

interface ManualCompactionSession {
	readonly sessionManager: { getEntries(): SessionEntry[]; getBranch(): SessionEntry[] };
	readonly settingsManager: { getCompactionSettings(): CompactionSettings };
	readonly extensionRunner: { hasHandlers(eventType: string): boolean };
}

/** Why a typed `/compact` should not start, or undefined when it has work to do. */
export function manualCompactionRefusal(
	session: ManualCompactionSession,
	customInstructions: string | undefined,
): string | undefined {
	const messageCount = session.sessionManager.getEntries().filter((entry) => entry.type === "message").length;
	if (messageCount < 2) return "Nothing to compact (no messages yet)";
	// An extension may compact what the built-in summarizer would not.
	if (session.extensionRunner.hasHandlers("session_before_compact")) return undefined;
	const settings = session.settingsManager.getCompactionSettings();
	const preparation = prepareCompaction(session.sessionManager.getBranch(), settings);
	if (preparation && hasNothingToSummarize(preparation, customInstructions)) {
		return "Nothing to compact (everything is recent enough to keep)";
	}
	return undefined;
}
