import { createHash } from "node:crypto";
import type { IdleReclaim } from "../../../src/core/subagent-lane-contract.ts";
import { readProcessGroupCpuTicks } from "../../../src/core/tools/bash-local-operations.ts";
import { type ProcessGroupReclaimProof, reclaimProcessGroup } from "./managed-process-tree.ts";

import { emptyUsage, type SingleResult } from "./subagent-runtime-types.ts";
import type { GraphTask } from "./workflow-graph.ts";

/** Pending lane whose process group shows no CPU progress this long is reclaimed. */
const DEFAULT_LANE_IDLE_RECLAIM_MS = 180_000;

/**
 * OMK_LANE_IDLE_RECLAIM_MS: unset or empty keeps the default; a positive integer within the
 * Node timer range overrides it; 0 or any other value disables the idle watch (undefined).
 */
export function resolveLaneIdleReclaimMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
	const raw = env.OMK_LANE_IDLE_RECLAIM_MS?.trim();
	if (raw === undefined || raw === "") return DEFAULT_LANE_IDLE_RECLAIM_MS;
	if (!/^\d+$/.test(raw)) return undefined;
	const ms = Number(raw);
	return ms > 0 && ms <= 2_147_483_647 ? ms : undefined;
}

const PER_TASK_OUTPUT_CAP = 50 * 1024;

export function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

export function failedResult(result: SingleResult): boolean {
	return (
		result.process?.terminationObserved === false ||
		result.exitCode !== 0 ||
		result.stopReason === "error" ||
		result.stopReason === "aborted"
	);
}

type ToolSummary = (name: string, args: Record<string, unknown>) => string;

function partialOutput(result: SingleResult, formatTool: ToolSummary): string {
	if (result.exitCode !== -1 && failedResult(result)) {
		const diagnostic = result.errorMessage || result.stderr;
		if (diagnostic) return diagnostic.slice(-4096);
	}
	if (result.exitCode === -1 && result.progress) return result.progress.text.slice(-4096);
	for (let i = result.messages.length - 1; i >= 0; i--) {
		const message = result.messages[i];
		if (message.role !== "assistant") continue;
		const lines: string[] = [];
		for (let j = message.content.length - 1; j >= 0 && lines.length < 5; j--) {
			const part = message.content[j];
			if (part.type === "text") lines.push(part.text.slice(-4096));
			else if (part.type === "toolCall") lines.push(formatTool(part.name, part.arguments));
		}
		if (lines.length > 0) return lines.reverse().join("\n");
	}
	return result.output?.slice(-4096) || (result.exitCode === -1 ? "(running...)" : "(no output)");
}

/** Display-only projection: preserve sibling state without promoting previews to receipts. */
export function formatPartialResults(results: readonly SingleResult[], formatTool: ToolSummary): string {
	return results
		.map((result) => {
			const icon = result.exitCode === -1 ? "⏳" : failedResult(result) ? "✗" : "✓";
			return `${icon} ${result.nodeId ?? result.agent}\n${partialOutput(result, formatTool)}`;
		})
		.join("\n\n");
}

export function laneResult(result: SingleResult):
	| void
	| { status: "failed" }
	| {
			status: "unsettled";
			settlement: Promise<void>;
			reclaim?: () => Promise<ProcessGroupReclaimProof>;
			idleReclaim?: IdleReclaim;
	  } {
	if (result.process?.terminationObserved === false) {
		const { pid, cleanup, settlement } = result.process;
		// A copy without the live Promise cannot prove termination, so the lane keeps its reservation.
		const unsettled = { status: "unsettled" as const, settlement: settlement ?? new Promise<void>(() => {}) };
		// Only a detached spawn makes pid the group id; otherwise no reclaim can prove anything.
		if (!(pid > 0 && cleanup.processGroup)) return unsettled;
		const idleMs = resolveLaneIdleReclaimMs();
		return {
			...unsettled,
			reclaim: () => reclaimProcessGroup(pid),
			...(idleMs === undefined ? {} : { idleReclaim: { idleMs, activity: () => readProcessGroupCpuTicks(pid) } }),
		};
	}
	if (failedResult(result)) return { status: "failed" };
}

export function blockedResult(task: GraphTask, reason = "blocked-dependency"): SingleResult {
	return {
		nodeId: task.id,
		agent: task.agent,
		agentSource: "unknown",
		task: task.task,
		exitCode: 1,
		messages: [],
		stderr: reason,
		stopReason: reason,
		usage: emptyUsage(),
	};
}

export function dependencyDigests(
	task: GraphTask,
	outputs: ReadonlyMap<string, string>,
): Readonly<Record<string, string>> {
	return Object.fromEntries(
		(task.dependsOn ?? []).map((id) => [
			id,
			createHash("sha256")
				.update(outputs.get(id) ?? "")
				.digest("hex"),
		]),
	);
}
