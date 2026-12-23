import {
	type Api,
	type AssistantMessage,
	type AssistantMessageDiagnostic,
	type AssistantMessageEventStream,
	appendAssistantMessageDiagnostic,
	createAssistantMessageEventStream,
	type Model,
} from "omk-ai";

/** What became of an error: the request went out again, or the caller should see a different error. */
export type EarlyErrorOutcome =
	| { readonly reissued: AssistantMessageEventStream; readonly diagnostic?: AssistantMessageDiagnostic }
	| { readonly report: AssistantMessage };

/**
 * Lets `recover` answer an error that arrived before any output, and keeps callers on one logical stream.
 * An error after the first forwarded event passes through: another request would emit a second "start" and
 * duplicate the assistant message. `recover` returns undefined for an error it has no answer to, and is
 * asked again when the reissued request fails, so it has to stop by itself.
 */
export function recoverBeforeOutput(
	model: Model<Api>,
	first: AssistantMessageEventStream,
	recover: (rejected: AssistantMessage) => Promise<EarlyErrorOutcome | undefined>,
	signal?: AbortSignal,
): AssistantMessageEventStream {
	const outer = createAssistantMessageEventStream();
	const unreported: AssistantMessageDiagnostic[] = [];
	const settle = (message: AssistantMessage): AssistantMessage => {
		for (const diagnostic of unreported.splice(0)) appendAssistantMessageDiagnostic(message, diagnostic);
		return message;
	};

	const pump = async (stream: AssistantMessageEventStream): Promise<void> => {
		let forwarded = false;
		for await (const event of stream) {
			if (event.type === "error") {
				const outcome = forwarded ? undefined : await recover(event.error);
				if (outcome !== undefined && "reissued" in outcome) {
					if (outcome.diagnostic !== undefined) unreported.push(outcome.diagnostic);
					await pump(outcome.reissued);
					return;
				}
				outer.push({ ...event, error: settle(outcome?.report ?? event.error) });
				return;
			}
			if (event.type === "done") settle(event.message);
			outer.push(event);
			forwarded = true;
		}
		// Preserve providers that return an explicit result without a terminal event.
		outer.end(settle(await stream.result()));
	};

	void pump(first).catch((error: unknown) => {
		// A dispatch-level throw (not a stream error) becomes a terminal error event so result() still settles.
		const reason = signal?.aborted ? "aborted" : "error";
		outer.push({
			type: "error",
			reason,
			error: {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: reason,
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			},
		});
		outer.end();
	});
	return outer;
}
