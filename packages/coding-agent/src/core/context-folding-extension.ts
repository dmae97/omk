/**
 * Opt-in Context Folding extension (`OMK_CONTEXT_FOLDING=1` or
 * `OMK_HARNESS_V32=1`). Tracks exploratory tool-call telemetry in a scoped
 * sub-trajectory branch and records folded SHA-256 receipts via
 * `omk:harness:context_fold` when `/fold` or branch folding completes.
 * Registers zero handlers when disabled for G0 parity.
 */

import { ContextFoldingManager, formatFoldedReceipt, isContextFoldingEnabled } from "./context-folding.ts";
import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import { estimateTextTokens } from "./text-token-estimate.ts";

export const HARNESS_CONTEXT_FOLD_EVENT = "omk:harness:context_fold";

export interface ContextFoldingExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly maxSummaryTokens?: number;
}

export function createContextFoldingExtension(options: ContextFoldingExtensionOptions = {}): ExtensionFactory {
	const env = options.env ?? process.env;
	return (omk: ExtensionAPI) => {
		if (!isContextFoldingEnabled(env)) return;
		const manager = new ContextFoldingManager({ maxSummaryTokens: options.maxSummaryTokens });
		let activeBranchId: string | undefined;

		omk.on("tool_result", (event) => {
			if (!activeBranchId) {
				activeBranchId = manager.beginBranch({ label: "session-explore", goal: "exploratory tool span" });
			}
			const text = event.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			const rawTokens = text.length > 0 ? estimateTextTokens(text).tokens : 0;
			manager.recordStep(activeBranchId, {
				toolName: event.toolName,
				summary: `${event.toolName} (${rawTokens} tok)`,
				errorSignature: event.isError ? `${event.toolName}:error` : undefined,
				rawTokens,
			});
			return undefined;
		});

		omk.registerCommand("fold", {
			description: "Fold active exploratory sub-trajectory into a receipt-signed summary",
			handler: async (args) => {
				if (!activeBranchId) return;
				const conclusion = args.trim() || "Folded active exploratory tool trajectory.";
				const receipt = manager.foldBranch(activeBranchId, { outcome: "resolved", conclusion });
				activeBranchId = undefined;
				omk.events.emit(HARNESS_CONTEXT_FOLD_EVENT, receipt);
				omk.appendEntry("context_folding_receipt", { ...receipt, rendered: formatFoldedReceipt(receipt) });
			},
		});
	};
}
