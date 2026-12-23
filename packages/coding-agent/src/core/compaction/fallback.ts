/**
 * What to do when compaction summarization cannot run.
 *
 * The resilience ladder, in order:
 *   1. the resolved compaction model (caller's `summarize`),
 *   2. the live session model — a pinned `compaction.model` can be quota-dead
 *      while the model the user is actively talking to still serves traffic,
 *   3. a deterministic trim that needs no model at all.
 *
 * Step 3 exists because the alternative is stranding the run: once context is
 * over the window, a failed compaction means no later turn can succeed until
 * the billing cycle resets.
 *
 * Kept out of `compaction.ts` so the ladder is unit-testable without an
 * AgentSession, and so neither module carries the other's growth.
 */

import type { AgentMessage } from "omk-agent-core";
import type { Model } from "omk-ai";
import { isSentToModel } from "../messages.ts";
import { isQuotaExhaustionMessage } from "../provider-resilience.ts";
import { requestAdmissionFailure } from "../request-admission-policy.ts";
import type { CompactionDetails, CompactionPreparation, CompactionResult } from "./compaction.ts";
import { applyCompactionKnowledgeTriage } from "./knowledge-triage.ts";
import { stripGeneratedRulesSection } from "./knowledge-triage-format.ts";
import { carriedSummaryBody, computeFileLists, formatFileOperations } from "./utils.ts";

/** Upper bound on the reason text persisted into the compaction entry. */
const DETERMINISTIC_REASON_MAX_CHARS = 512;
/** Upper bound on the prior summary carried forward verbatim. */
const CARRIED_SUMMARY_MAX_CHARS = 16_384;
/** Upper bound on the request of the running turn copied verbatim. */
const CARRIED_REQUEST_MAX_CHARS = 4_000;

const DETERMINISTIC_EMERGENCY_HEADING = "## Deterministic emergency compaction";

/**
 * Detail shape unique to the no-model path. Kept here rather than on
 * `CompactionDetails` so a reader of a normal entry never has to wonder why a
 * `deterministicEmergency` flag exists on it.
 */
export interface DeterministicCompactionDetails extends CompactionDetails {
	readonly deterministicEmergency: true;
	/** Sanitized, bounded reason the model path was unavailable. */
	readonly deterministicReason: string;
}

/** Keeps both ends when too long: a carried summary records the current turn at its end. */
function boundedSanitizedText(value: string, maxChars: number): string {
	const sanitized = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "").trim();
	if (sanitized.length <= maxChars) return sanitized;
	const head = Math.ceil(maxChars * 0.6);
	return `${sanitized.slice(0, head)}\u2026${sanitized.slice(sanitized.length - (maxChars - head - 1))}`;
}

function messageText(message: AgentMessage): string[] {
	const content = "content" in message ? message.content : "";
	const text =
		typeof content === "string"
			? content
			: content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	return text.trim().length > 0 ? [text] : [];
}

/**
 * What the run still working was asked to do: its opening wake-up prompt and its user messages, steering
 * included. A run opened by an empty continuation takes the request before it.
 */
function runningRequest(preparation: CompactionPreparation): string[] {
	const { isSplitTurn, messagesToSummarize, turnPrefixMessages } = preparation;
	if (!isSplitTurn) return [];
	const messages = [...messagesToSummarize, ...turnPrefixMessages];
	// A reply that neither asks for a tool nor failed (failures are retried) ends a run.
	let start = messages.length;
	while (start > 0 && !endsRun(messages[start - 1])) start--;
	let opening = true;
	const asked = messages.slice(start).flatMap((message) => {
		opening = opening && message.role === "custom" && isSentToModel(message);
		return opening || message.role === "user" ? messageText(message) : [];
	});
	if (asked.length > 0) return asked;
	return messagesToSummarize.flatMap((message) => (message.role === "user" ? messageText(message) : [])).slice(-1);
}

function endsRun(message: AgentMessage): boolean {
	return message.role === "assistant" && message.stopReason !== "toolUse" && message.stopReason !== "error";
}

/**
 * Compact without a model.
 *
 * Keeps exactly what `prepareCompaction()` already derived deterministically —
 * the prior summary, source-bound user rules, and file operations — plus the
 * request of a split turn and the recent window the cut point preserved. It never claims to be a model summary:
 * the heading and `details.deterministicEmergency` mark it as a trim, because
 * the dropped turns were discarded without semantic summarization.
 *
 * Takes no model, key, or stream function: the signature itself proves no
 * provider call can occur on this path.
 */
export function compactDeterministic(preparation: CompactionPreparation, reason: string): CompactionResult {
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		tokensBefore,
		previousSummary,
		previousRuleHistory,
		currentRuleEntries,
		fileOps,
	} = preparation;

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	const safeReason = boundedSanitizedText(reason, DETERMINISTIC_REASON_MAX_CHARS);
	const carried =
		previousSummary === undefined
			? ""
			: boundedSanitizedText(carriedSummaryBody(previousSummary, fileOps), CARRIED_SUMMARY_MAX_CHARS);
	// A request that quotes a rules heading must not make triage cut the sections after it.
	const request = stripGeneratedRulesSection(
		boundedSanitizedText(runningRequest(preparation).join("\n\n"), CARRIED_REQUEST_MAX_CHARS),
	);

	const sections = [
		DETERMINISTIC_EMERGENCY_HEADING,
		"Model summarization was unavailable, so the context was trimmed deterministically " +
			"rather than leaving the session unable to continue. This is not a model-generated " +
			"summary: older turns were dropped without semantic summarization, and only the " +
			"structured state below plus the retained recent window survive.",
		`Cause: ${safeReason.length > 0 ? safeReason : "unspecified summarization failure"}`,
	];
	if (request.length > 0) sections.push(`### Latest request (verbatim)\n\n${request}`);
	if (carried.length > 0) {
		sections.push(`### Carried forward from the previous compaction\n\n${carried}`);
	}

	const triage = applyCompactionKnowledgeTriage({
		generatedSummary: sections.join("\n\n"),
		currentMessages: [...messagesToSummarize, ...turnPrefixMessages],
		currentEntries: currentRuleEntries,
		previousRules: previousRuleHistory?.rules,
		previousSummary,
		previousEntries: previousRuleHistory?.entries,
	});

	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	const summary = triage.summary + formatFileOperations(readFiles, modifiedFiles);

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		details: {
			readFiles,
			modifiedFiles,
			preservedRules: [...triage.preservedRules],
			deterministicEmergency: true,
			deterministicReason: safeReason,
		} satisfies DeterministicCompactionDetails,
	};
}

export interface SummarizationFallbackInput {
	readonly preparation: CompactionPreparation;
	readonly primaryModel: Model<any>;
	/** The model the session is actually running, when known. */
	readonly sessionModel: Model<any> | undefined;
	/**
	 * Summarize on one model, resolving that model's own credentials. A
	 * cross-provider rescue must not inherit the failed model's key or headers.
	 */
	readonly summarize: (model: Model<any>) => Promise<CompactionResult>;
	readonly isAborted: () => boolean;
	/**
	 * Rescue on every summarization failure, not only quota exhaustion.
	 * Overflow recovery is the session's last chance before the provider
	 * 400 strands it, so a non-quota failure (e.g. a failover candidate's
	 * entitlement 403 surfaced mid-chain) must also reach the trim — a
	 * persistent per-provider permission failure will not heal on retry.
	 * Manual/threshold compaction keeps the quota-only gate: a transient
	 * primary failure there must propagate as an error, not silently
	 * degrade the summary.
	 */
	readonly alwaysRescue?: boolean;
}

function sameModel(a: Model<any>, b: Model<any>): boolean {
	return a.provider === b.provider && a.id === b.id;
}

/**
 * Failures the ladder may degrade past even without `alwaysRescue`.
 *
 * Quota exhaustion is the classic rescue case. A context-overflow refusal is the
 * other one that cannot heal on retry: the transcript is already over the
 * window, so replaying the same request fails the same way forever. Without
 * this class, threshold and manual compaction — the only paths that can shrink
 * the transcript — hard-fail exactly when the session is stuck over the limit.
 * Transient transport failures are deliberately absent: a 503 must retry its
 * model, not silently degrade the summary.
 */
function isRescueableSummarizationFailure(message: string): boolean {
	if (isQuotaExhaustionMessage(message)) return true;
	if (requestAdmissionFailure(message)?.code === "context_overflow") return true;
	if (/prompt is too long|input is too long|maximum context/i.test(message)) return true;
	// A context-dimension word *and* an overflow verb: "model has no context
	// window" (a configuration refusal) must not silently degrade a summary.
	return (
		/context[_ .-]?(?:length|window|size|limit)|too many tokens/i.test(message) &&
		/exceed|overflow|too (?:long|large|many)|maximum|over (?:the )?(?:limit|window)/i.test(message)
	);
}

/**
 * Run the summarization ladder. Aborts and (without `alwaysRescue`) failures
 * outside the quota/overflow classes propagate unchanged — a transient 503 must
 * retry its model, not silently degrade.
 */
export async function summarizeWithFallback(input: SummarizationFallbackInput): Promise<CompactionResult> {
	try {
		return await input.summarize(input.primaryModel);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (input.isAborted()) throw error;
		if (!input.alwaysRescue && !isRescueableSummarizationFailure(message)) throw error;

		const session = input.sessionModel;
		if (session !== undefined && !sameModel(session, input.primaryModel)) {
			try {
				return await input.summarize(session);
			} catch (rescueError) {
				if (input.isAborted()) throw rescueError;
				// Session model could not help either; fall through to the trim.
			}
		}
		return compactDeterministic(input.preparation, message);
	}
}
