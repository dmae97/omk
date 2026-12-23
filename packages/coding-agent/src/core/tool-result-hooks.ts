import type { AfterToolCallContext, AfterToolCallResult } from "omk-agent-core";
import type { ExtensionRunner } from "./extensions/runner.ts";

/**
 * Let extensions see and rewrite a tool result before the model reads it.
 * `replacement` is the session's own stand-in for the executed result, if any.
 */
export async function applyToolResultHooks(
	runner: ExtensionRunner,
	{ toolCall, args, result: executed, isError }: AfterToolCallContext,
	replacement: AfterToolCallResult | undefined,
	fromMcp: boolean,
): Promise<AfterToolCallResult | undefined> {
	const content = replacement?.content ?? executed.content;
	const details = replacement ? replacement.details : executed.details;
	// An MCP server reports a failed call inside an ordinary result, so only its details say it failed.
	const failed = isError || (fromMcp && (details as { isError?: unknown } | undefined)?.isError === true);
	const unchanged = failed === isError ? replacement : { ...replacement, isError: failed };
	if (!runner.hasHandlers("tool_result")) return unchanged;

	const hooked = await runner.emitToolResult({
		type: "tool_result",
		toolName: toolCall.name,
		toolCallId: toolCall.id,
		input: args as Record<string, unknown>,
		content,
		details,
		isError: failed,
	});
	if (!hooked) return unchanged;
	return { content: hooked.content, details: hooked.details, isError: hooked.isError ?? failed };
}
