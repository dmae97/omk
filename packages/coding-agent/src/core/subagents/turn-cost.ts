import type { StreamFn } from "omk-agent-core";
import type { AssistantMessage } from "omk-ai";
import { settledRunCostUsd } from "../extensions/builtin/goal-cost-accounting.ts";

/** Priced like a lead call, but one cut off before its usage arrived may still be billed, so it is unknown. */
function callCostUsd(message: AssistantMessage): number | undefined {
	const usage = message.usage;
	const used = usage ? usage.input + usage.output + usage.cacheRead + usage.cacheWrite : 0;
	if (message.stopReason === "aborted" && !(used > 0)) return undefined;
	return settledRunCostUsd([message]);
}

/**
 * Meter every provider request sent through `agent`, compaction summaries included. The returned function
 * gives the spend since its last call, or `undefined` when any of those requests has no known cost.
 */
export function meterProviderCost(agent: { streamFn: StreamFn }): () => number | undefined {
	const source = agent.streamFn;
	let calls: Array<{ costUsd?: number }> = [];
	agent.streamFn = async (model, context, options) => {
		// A request cancelled before it starts is never sent.
		if (options?.signal?.aborted) return source(model, context, options);
		const call: { costUsd?: number } = {};
		calls.push(call);
		const stream = await source(model, context, options);
		void stream.result().then(
			(message) => {
				call.costUsd = callCostUsd(message);
			},
			() => {},
		);
		return stream;
	};
	return () => {
		let total: number | undefined = 0;
		for (const { costUsd } of calls)
			total = total === undefined || costUsd === undefined ? undefined : total + costUsd;
		calls = [];
		return total;
	};
}
