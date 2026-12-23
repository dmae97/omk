import { isToolResultEnvelope } from "omk-agent-core";

/** True for the stand-in result of a cancelled call: the tool gave no verdict, so it is not a failure. */
export function isAbortedToolResult(result: unknown): boolean {
	const envelope = (result as { details?: { omk?: unknown } } | null | undefined)?.details?.omk;
	return isToolResultEnvelope(envelope) && envelope.disposition === "aborted";
}
