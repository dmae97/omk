import { join } from "node:path";
import type { DurableGoalSnapshot } from "../../durable-goal.ts";
import { DurableGoalStore } from "../../durable-goal-store.ts";
import type { GoalAcceptance } from "../../goal-acceptance.ts";
import { goalStateDirectory } from "../../goal-verification.ts";
import type { ExtensionAPI } from "../types.ts";
import { displayCommand } from "./goal-controller-text.ts";

export const GOAL_PIN_CUSTOM_TYPE = "goal_pin";

export function goalPath(cwd: string): string {
	return join(goalStateDirectory(cwd), "current.json");
}

/** The goal contract restated verbatim from the journal and the process approval, never from the summary. */
export function formatGoalPin(goal: DurableGoalSnapshot, acceptance: GoalAcceptance): string {
	const command = acceptance.approvedCommand(goal);
	const locked = acceptance.lockedPaths(goal)?.size ?? 0;
	const check =
		command === undefined
			? "acceptance check: none approved"
			: `acceptance check: \`${displayCommand(command)}\`${locked > 0 ? ` (${locked} locked files)` : ""}; the goal completes only when it passes on the current workspace`;
	return [
		"Pinned active goal, restated by OMK after context compaction. The user set it with /goal; summaries do not replace it.",
		`objective: ${goal.objective}`,
		`round: ${goal.completedRounds}/${goal.maxRounds}`,
		check,
	].join("\n");
}

/** After every compaction, re-add the active goal so lossy summaries cannot drop or reword it. */
export function registerGoalCompactionPin(omk: ExtensionAPI, acceptance: GoalAcceptance): void {
	omk.on("session_compact", async (_event, ctx) => {
		let goal: DurableGoalSnapshot | null;
		try {
			goal = await new DurableGoalStore(goalPath(ctx.cwd)).current();
		} catch {
			return; // An unreadable journal is reported by the settle path; the pin is best effort.
		}
		if (goal?.status !== "active") return;
		omk.sendMessage({ customType: GOAL_PIN_CUSTOM_TYPE, content: formatGoalPin(goal, acceptance), display: false });
	});
}
