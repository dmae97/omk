import type { AgentMessage } from "omk-agent-core";
import type { ToolResultMessage } from "omk-ai";
import { type Component, type MarkdownTheme, Spacer, type TUI } from "omk-tui";
import { parseSkillBlock } from "../../core/agent-session.ts";
import type { ExtensionRunner } from "../../core/extensions/runner.ts";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import type { CustomEntry, SessionContext, SessionEntry } from "../../core/session-manager.ts";
import type { TruncationResult } from "../../core/tools/truncate.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { BashExecutionComponent } from "./components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "./components/branch-summary-message.ts";
import type { ChatContainer } from "./components/chat-container.ts";
import { CompactionSummaryMessageComponent } from "./components/compaction-summary-message.ts";
import { CustomEntryComponent } from "./components/custom-entry.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { LazyChatComponent } from "./components/lazy-chat-component.ts";
import { SkillInvocationMessageComponent } from "./components/skill-invocation-message.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { UserMessageComponent } from "./components/user-message.ts";

export interface SessionContextHydrationHost {
	readonly chatContainer: ChatContainer;
	readonly pendingTools: Map<string, ToolExecutionComponent>;
	readonly ui: TUI;
	readonly cwd: string;
	readonly getMarkdownTheme: () => MarkdownTheme;
	readonly getHideThinkingBlock: () => boolean;
	readonly getHiddenThinkingLabel: () => string;
	readonly getToolOutputExpanded: () => boolean;
	readonly getShowImages: () => boolean;
	readonly getImageWidthCells: () => number;
	readonly getRetryAttempt: () => number;
	readonly isStreaming: () => boolean;
	readonly getUserMessageText: (message: Extract<AgentMessage, { role: "user" }>) => string;
	readonly getRegisteredToolDefinition: (name: string) => ToolDefinition | undefined;
	readonly getMessageRenderer: ExtensionRunner["getMessageRenderer"];
	readonly getEntryRenderer: ExtensionRunner["getEntryRenderer"];
	readonly getBranchEntries: () => readonly SessionEntry[];
	readonly addEditorHistory: (text: string) => void;
	readonly updateFooter?: () => void;
}

function buildToolComponent(
	host: SessionContextHydrationHost,
	name: string,
	id: string,
	args: unknown,
): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		name,
		id,
		args,
		{ showImages: host.getShowImages(), imageWidthCells: host.getImageWidthCells() },
		host.getRegisteredToolDefinition(name),
		host.ui,
		host.cwd,
	);
	component.setExpanded(host.getToolOutputExpanded());
	return component;
}

function addSettledMessage(
	host: SessionContextHydrationHost,
	message: AgentMessage,
	options: { populateHistory?: boolean },
): void {
	const addLazy = (factory: () => Component) => host.chatContainer.addChild(new LazyChatComponent(factory));
	switch (message.role) {
		case "bashExecution": {
			addLazy(() => {
				const component = new BashExecutionComponent(message.command, host.ui, message.excludeFromContext);
				if (message.output) component.appendOutput(message.output);
				component.setComplete(
					message.exitCode,
					message.cancelled,
					message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
					message.fullOutputPath,
				);
				return component;
			});
			break;
		}
		case "custom": {
			if (message.display) {
				const renderer = host.getMessageRenderer(message.customType);
				addLazy(() => {
					const component = new CustomMessageComponent(message, renderer, host.getMarkdownTheme());
					component.setExpanded(host.getToolOutputExpanded());
					return component;
				});
			}
			break;
		}
		case "compactionSummary": {
			host.chatContainer.addChild(new Spacer(1));
			addLazy(() => {
				const component = new CompactionSummaryMessageComponent(message, host.getMarkdownTheme());
				component.setExpanded(host.getToolOutputExpanded());
				return component;
			});
			break;
		}
		case "branchSummary": {
			host.chatContainer.addChild(new Spacer(1));
			addLazy(() => {
				const component = new BranchSummaryMessageComponent(message, host.getMarkdownTheme());
				component.setExpanded(host.getToolOutputExpanded());
				return component;
			});
			break;
		}
		case "user": {
			const textContent = host.getUserMessageText(message);
			if (!textContent) break;
			if (host.chatContainer.children.length > 0) host.chatContainer.addChild(new Spacer(1));
			const skillBlock = parseSkillBlock(textContent);
			if (skillBlock) {
				addLazy(() => {
					const component = new SkillInvocationMessageComponent(skillBlock, host.getMarkdownTheme());
					component.setExpanded(host.getToolOutputExpanded());
					return component;
				});
				if (skillBlock.userMessage) {
					const userText = skillBlock.userMessage;
					addLazy(() => new UserMessageComponent(userText, host.getMarkdownTheme()));
				}
			} else {
				addLazy(() => new UserMessageComponent(textContent, host.getMarkdownTheme()));
			}
			if (options.populateHistory) host.addEditorHistory(textContent);
			break;
		}
		case "assistant": {
			addLazy(
				() =>
					new AssistantMessageComponent(
						message,
						host.getHideThinkingBlock(),
						host.getMarkdownTheme(),
						host.getHiddenThinkingLabel(),
					),
			);
			break;
		}
		case "toolResult":
			break;
	}
}

/**
 * Hydrate session history into `ChatContainer` lazily for settled items.
 * Unmatched pending tool calls remain eager so live streaming updates attach immediately.
 */
export function hydrateSessionContextToChat(
	host: SessionContextHydrationHost,
	sessionContext: SessionContext,
	options: { updateFooter?: boolean; populateHistory?: boolean } = {},
): void {
	host.pendingTools.clear();
	if (options.updateFooter) host.updateFooter?.();

	const toolResults = new Map<string, ToolResultMessage>();
	for (const message of sessionContext.messages) {
		if (message.role === "toolResult") toolResults.set(message.toolCallId, message);
	}

	const renderedPendingTools = new Map<string, ToolExecutionComponent>();
	for (const message of sessionContext.messages) {
		if (message.role === "assistant") {
			addSettledMessage(host, message, options);
			for (const content of message.content) {
				if (content.type !== "toolCall") continue;
				const matchedResult = toolResults.get(content.id);
				if (message.stopReason === "aborted" || message.stopReason === "error") {
					const errorMessage =
						message.stopReason === "aborted"
							? host.getRetryAttempt() > 0
								? `Aborted after ${host.getRetryAttempt()} retry attempt${host.getRetryAttempt() > 1 ? "s" : ""}`
								: "Operation aborted"
							: message.errorMessage || "Error";
					host.chatContainer.addChild(
						new LazyChatComponent(() => {
							const component = buildToolComponent(host, content.name, content.id, content.arguments);
							component.updateResult({ content: [{ type: "text", text: errorMessage }], isError: true });
							return component;
						}),
					);
				} else if (matchedResult) {
					host.chatContainer.addChild(
						new LazyChatComponent(() => {
							const component = buildToolComponent(host, content.name, content.id, content.arguments);
							component.updateResult(matchedResult);
							return component;
						}),
					);
				} else {
					const component = buildToolComponent(host, content.name, content.id, content.arguments);
					host.chatContainer.addChild(component);
					renderedPendingTools.set(content.id, component);
				}
			}
		} else if (message.role !== "toolResult") {
			addSettledMessage(host, message, options);
		}
	}

	for (const entry of host.getBranchEntries()) {
		if (entry.type !== "custom") continue;
		const renderer = host.getEntryRenderer(entry.customType);
		if (!renderer) continue;
		const customEntry: CustomEntry = entry;
		host.chatContainer.addChild(
			new LazyChatComponent(() => {
				const component = new CustomEntryComponent(customEntry, renderer);
				component.setExpanded(host.getToolOutputExpanded());
				return component;
			}),
		);
	}

	for (const [toolCallId, component] of renderedPendingTools) {
		host.pendingTools.set(toolCallId, component);
	}
	if (!host.isStreaming()) host.chatContainer.settleAll();
	host.ui.requestRender();
}
