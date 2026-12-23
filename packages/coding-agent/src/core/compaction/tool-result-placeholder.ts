import type { ToolResultMessage } from "omk-ai";

export interface ToolResultPlaceholder {
	readonly message: ToolResultMessage;
	readonly savedBytes: number;
}

/** The result with its text replaced by one line that says what is missing and where to get it back. */
export function toolResultPlaceholder(message: ToolResultMessage): ToolResultPlaceholder {
	const { bytes, lines } = measureText(message);
	const log = (message.details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
	const recovery = typeof log === "string" ? `full output: ${log}` : "re-run to see";
	const text = `[old tool output: ${lines} lines, ${bytes} bytes omitted; ${recovery}]`;
	const savedBytes = bytes - Buffer.byteLength(text, "utf8");
	if (savedBytes <= 0) return { message, savedBytes: 0 };
	const nonText = message.content.filter((block) => block.type !== "text");
	return { message: { ...message, content: [{ type: "text", text }, ...nonText] }, savedBytes };
}

function measureText(message: ToolResultMessage): { readonly bytes: number; readonly lines: number } {
	let bytes = 0;
	let lines = 0;
	for (const block of message.content) {
		if (block.type !== "text") continue;
		bytes += Buffer.byteLength(block.text, "utf8");
		lines += block.text.length === 0 ? 0 : block.text.split("\n").length;
	}
	return { bytes, lines };
}
