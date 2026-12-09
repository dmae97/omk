import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import {
	enforceToolResultBudget,
	isToolResultBudgetEnabled,
	type ToolResultBudgetOptions,
} from "./tool-result-budget.ts";

export function createToolResultBudgetExtension(options: ToolResultBudgetOptions = {}): ExtensionFactory {
	return (omk: ExtensionAPI): void => {
		const env = options.env ?? process.env;
		if (!isToolResultBudgetEnabled(env)) return;

		omk.on("tool_result", (event) => {
			const outcome = enforceToolResultBudget(event.toolName, event.content, options);
			if (!outcome.trimmed) return undefined;
			return { content: outcome.content };
		});
	};
}

export default createToolResultBudgetExtension();
