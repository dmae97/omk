/**
 * Opt-in Hashline Edit extension (`OMK_HASHLINE_EDIT=1` or
 * `OMK_HARNESS_V32=1`). Annotates successful `read` tool text results with
 * deterministic 4-hex-char content-hash line anchors (`L:hhhh| ...`) so
 * downstream edits can verify exact line identity fail-closed. Registers zero
 * handlers when disabled for G0 parity.
 */

import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import { formatHashlinedLines, isHashlineEditEnabled } from "./hashline-edit.ts";

export const HARNESS_HASHLINE_ANNOTATED_EVENT = "omk:harness:hashline_annotated";

export interface HashlineEditExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
}

export function createHashlineEditExtension(options: HashlineEditExtensionOptions = {}): ExtensionFactory {
	const env = options.env ?? process.env;
	return (omk: ExtensionAPI) => {
		if (!isHashlineEditEnabled(env)) return;

		omk.on("tool_result", (event) => {
			if (event.toolName !== "read" || event.isError) return undefined;
			const startLineRaw =
				event.input && typeof event.input === "object"
					? (event.input as Record<string, unknown>).offset
					: undefined;
			const startLine =
				typeof startLineRaw === "number" && Number.isInteger(startLineRaw) && startLineRaw >= 1 ? startLineRaw : 1;
			let annotated = false;
			const content = event.content.map((block) => {
				if (block.type !== "text" || block.text.length === 0) return block;
				annotated = true;
				return { ...block, text: formatHashlinedLines(block.text, startLine) };
			});
			if (!annotated) return undefined;
			omk.events.emit(HARNESS_HASHLINE_ANNOTATED_EVENT, { toolCallId: event.toolCallId, startLine });
			return { content };
		});
	};
}
