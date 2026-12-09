/**
 * Opt-in per-tool error circuit breaker extension (`OMK_TOOL_CIRCUIT_BREAKER=1`).
 *
 * Blocks calls to failing non-exempt tools once consecutive errors cross threshold,
 * allows single half-open recovery probes after cooldown time or turns, and resets
 * on session start or non-extension user input. No-op when the flag is off.
 */

import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import {
	isToolCircuitBreakerEnabled,
	resolveCircuitFailureThreshold,
	ToolCircuitBreaker,
} from "./tool-circuit-breaker.ts";

const MAX_BLOCKED_CALL_IDS = 256;

export interface ToolCircuitBreakerExtensionOptions {
	readonly breaker?: ToolCircuitBreaker;
	readonly env?: NodeJS.ProcessEnv;
}

function extractTextContent(content: readonly { type: string; text?: string }[]): string {
	return content
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text ?? "")
		.join("\n")
		.trim();
}

export function createToolCircuitBreakerExtension(options: ToolCircuitBreakerExtensionOptions = {}): ExtensionFactory {
	return (omk: ExtensionAPI): void => {
		const env = options.env ?? process.env;
		if (!isToolCircuitBreakerEnabled(env)) return;

		const breaker =
			options.breaker ??
			new ToolCircuitBreaker({
				failureThreshold: resolveCircuitFailureThreshold(env),
			});
		const blockedCallIds = new Set<string>();

		const reset = (): void => {
			blockedCallIds.clear();
			breaker.reset();
		};

		omk.on("session_start", reset);
		omk.on("input", (event) => {
			if (event.source !== "extension") reset();
		});

		omk.on("tool_call", (event) => {
			const decision = breaker.beforeCall(event.toolName);
			if (!decision.allowed) {
				blockedCallIds.add(event.toolCallId);
				if (blockedCallIds.size > MAX_BLOCKED_CALL_IDS) {
					const oldest = blockedCallIds.values().next().value;
					if (oldest !== undefined) blockedCallIds.delete(oldest);
				}
				return { block: true, reason: decision.reason };
			}
			blockedCallIds.delete(event.toolCallId);
			return undefined;
		});

		omk.on("tool_result", (event) => {
			if (blockedCallIds.delete(event.toolCallId)) return undefined;
			if (event.isError) {
				breaker.recordFailure(event.toolName, extractTextContent(event.content));
			} else {
				breaker.recordSuccess(event.toolName);
			}
			return undefined;
		});

		omk.on("turn_end", () => {
			breaker.onTurnEnd();
		});
	};
}

export default createToolCircuitBreakerExtension();
