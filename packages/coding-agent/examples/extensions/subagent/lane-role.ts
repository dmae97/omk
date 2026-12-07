import type { SubagentOrchestrationRole } from "../../../src/core/subagent-lane-contract.ts";
import type { AgentConfig } from "./agents.ts";

const WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "bash"]);

function roleFromName(name: string): SubagentOrchestrationRole | undefined {
	const lower = name.toLowerCase();
	if (lower.includes("security") || lower.includes("sec-")) return "security";
	if (lower.includes("critic") || lower.includes("review") || lower.includes("audit")) return "critic";
	if (lower.includes("visual-qa") || lower.includes("visual_qa")) return "visual-qa";
	if (lower.includes("architect")) return "architect";
	if (
		lower.includes("plan") ||
		lower.includes("scout") ||
		lower.includes("research") ||
		lower.includes("explor") ||
		lower.includes("inspect")
	) {
		return "planner";
	}
	return undefined;
}

/**
 * Derive the orchestration role for a subagent lane instead of hardcoding `executor`.
 * Explicit `writeScope` or write-capable agent tools stay `executor` (serialized writer).
 * Read-only agents map to a non-writing orchestration role so independent lanes can run in parallel.
 */
export function inferSubagentLaneRole(
	agentName: string,
	agents: readonly Pick<AgentConfig, "name" | "tools">[],
	writeScope?: readonly string[],
): SubagentOrchestrationRole {
	if (writeScope && writeScope.length > 0) return "executor";
	const config = agents.find((agent) => agent.name === agentName);
	if (config?.tools && config.tools.length > 0) {
		const hasWriteTool = config.tools.some((tool) => WRITE_TOOLS.has(tool));
		if (hasWriteTool) return "executor";
		return roleFromName(agentName) ?? "planner";
	}
	return roleFromName(agentName) ?? "executor";
}
