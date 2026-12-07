/** Reading the finish-check turns' replies from the messages of a settled run. */
import { hasFinishCheckLedgerLines } from "../../finish-check-requirements.ts";
import { GOAL_SETTLED_OUTCOME_EVENT } from "./goal-controller-text.ts";

export function assistantText(message: unknown): string {
	const content = (message as { role?: string; content?: unknown } | undefined)?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: { type?: string; text?: string }) => (part?.type === "text" ? (part.text ?? "") : ""))
		.join("\n");
}

/**
 * The text the turn's REQ lines are read from: the latest assistant message of
 * this run that has any, else the last assistant message. `messages` holds only
 * the run that just settled, so an earlier turn's lines are never read. `hasLines`
 * picks the line kind (REQ lines by default; the verifier also looks for VERIFY and VERDICT).
 */
export function ledgerReply(messages: readonly unknown[], hasLines = hasFinishCheckLedgerLines): string {
	let fallback: string | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		if ((messages[index] as { role?: string } | undefined)?.role !== "assistant") continue;
		const text = assistantText(messages[index]);
		if (hasLines(text)) return text;
		fallback ??= text;
	}
	return fallback ?? "";
}

const VERIFY_REPLY_LINE = /^[\s>*`-]*(?:VERIFY\s+\d+\s*:|VERDICT\s*:)/im;

/** Whether a verifier reply has `VERIFY n:`/`VERDICT:` lines or the `REQ` lines it may measure (spec 032). */
export function hasVerifierReplyLines(text: string): boolean {
	return hasVerifyReplyLines(text) || hasFinishCheckLedgerLines(text);
}

/** Whether `text` has a spec 032 `VERIFY n:` or `VERDICT:` line. */
export function hasVerifyReplyLines(text: string): boolean {
	return VERIFY_REPLY_LINE.test(text);
}

/** Tracks whether `/goal` already completed, blocked, or stopped the current user task. */
export function trackGoalHalted(
	events: { on?(channel: string, handler: (payload: unknown) => void): void } | undefined,
) {
	let halted = false;
	events?.on?.(GOAL_SETTLED_OUTCOME_EVENT, (payload) => {
		const outcome = (payload as { readonly outcome?: unknown } | undefined)?.outcome;
		if (outcome === "completed" || outcome === "blocked" || outcome === "stopped") halted = true;
	});
	return {
		get value() {
			return halted;
		},
		reset() {
			halted = false;
		},
	};
}
