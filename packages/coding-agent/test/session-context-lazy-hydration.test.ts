import type { AgentMessage } from "omk-agent-core";
import type { AssistantMessage, ToolResultMessage } from "omk-ai";
import { TUI } from "omk-tui";
import { describe, expect, it } from "vitest";
import type { SessionContext } from "../src/core/session-manager.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { ChatContainer } from "../src/modes/interactive/components/chat-container.ts";
import { LazyChatComponent, unwrapMaterializedChild } from "../src/modes/interactive/components/lazy-chat-component.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { UserMessageComponent } from "../src/modes/interactive/components/user-message.ts";
import {
	hydrateSessionContextToChat,
	type SessionContextHydrationHost,
} from "../src/modes/interactive/session-context-hydration.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";

class SinkTerminal {
	columns = 120;
	rows = 40;
	kittyProtocolActive = false;
	bytes = 0;
	write(data: string) {
		this.bytes += Buffer.byteLength(data, "utf8");
	}
	start() {}
	stop() {}
	drainInput() {
		return Promise.resolve();
	}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
}

function makeTurnMessages(i: number): AgentMessage[] {
	const user: AgentMessage = {
		role: "user",
		content: [{ type: "text", text: `Please inspect module ${i} and verify cache behavior.` }],
		timestamp: i * 3,
	};
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{
				type: "text",
				text: `## Step ${i}\n\nChecking \`src/module-${i}.ts\`.\n\n\`\`\`ts\nexport const n${i} = ${i};\n\`\`\``,
			},
			{
				type: "toolCall",
				id: `call-${i}`,
				name: "bash",
				arguments: { command: `echo line-${i}` },
			},
		],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: i * 3 + 1,
	};
	const toolResult: ToolResultMessage = {
		role: "toolResult",
		toolCallId: `call-${i}`,
		toolName: "bash",
		content: [{ type: "text", text: `out-${i}-a\nout-${i}-b\nout-${i}-c` }],
		isError: false,
		timestamp: i * 3 + 2,
	};
	return [user, assistant, toolResult];
}

function makeHost(chatContainer: ChatContainer, tui: TUI, overrides: Partial<SessionContextHydrationHost> = {}) {
	const history: string[] = [];
	const pendingTools = new Map<string, ToolExecutionComponent>();
	let expanded = false;
	let hideThinking = false;
	const host: SessionContextHydrationHost = {
		chatContainer,
		pendingTools,
		ui: tui,
		cwd: process.cwd(),
		getMarkdownTheme: () => getMarkdownTheme(),
		getHideThinkingBlock: () => hideThinking,
		getHiddenThinkingLabel: () => "Thinking...",
		getToolOutputExpanded: () => expanded,
		getShowImages: () => false,
		getImageWidthCells: () => 60,
		getRetryAttempt: () => 0,
		isStreaming: () => false,
		getUserMessageText: (msg) =>
			typeof msg.content === "string"
				? msg.content
				: msg.content
						.filter((b): b is { type: "text"; text: string } => b.type === "text")
						.map((b) => b.text)
						.join("\n"),
		getRegisteredToolDefinition: () => undefined,
		getMessageRenderer: () => undefined,
		getEntryRenderer: () => undefined,
		getBranchEntries: () => [],
		addEditorHistory: (text) => history.push(text),
		...overrides,
	};
	return {
		host,
		history,
		pendingTools,
		setExpanded: (v: boolean) => {
			expanded = v;
		},
		setHideThinking: (v: boolean) => {
			hideThinking = v;
		},
	};
}

describe("Issue #104: lazy session context hydration", () => {
	it("defers off-screen component construction on first paint while populating full editor history", () => {
		initTheme("dark");
		const terminal = new SinkTerminal();
		const tui = new TUI(terminal as never);
		const chat = new ChatContainer();
		chat.setPrefixSeedViewport(50, () => terminal.rows);
		tui.addChild(chat);

		const messages: AgentMessage[] = [];
		const turnCount = 600;
		for (let i = 0; i < turnCount; i++) messages.push(...makeTurnMessages(i));
		const context: SessionContext = { messages, thinkingLevel: "off", model: null };

		const { host, history, pendingTools } = makeHost(chat, tui);
		const hydrateStart = performance.now();
		hydrateSessionContextToChat(host, context, { populateHistory: true });
		const hydrateMs = performance.now() - hydrateStart;

		const lazyBefore = chat.children.filter((c): c is LazyChatComponent => c instanceof LazyChatComponent);
		expect(lazyBefore.length).toBe(turnCount * 3);
		expect(lazyBefore.every((c) => !c.isMaterialized)).toBe(true);
		expect(history).toHaveLength(turnCount);
		expect(pendingTools.size).toBe(0);

		const doRender = () => (tui as unknown as { doRender(): void }).doRender();
		const renderStart = performance.now();
		doRender();
		const firstFrameMs = performance.now() - renderStart;

		const materializedAfterFirst = lazyBefore.filter((c) => c.isMaterialized).length;
		const unmaterializedAfterFirst = lazyBefore.length - materializedAfterFirst;
		expect(materializedAfterFirst).toBeGreaterThan(0);
		expect(unmaterializedAfterFirst).toBeGreaterThan(lazyBefore.length * 0.75);
		expect(chat.getVirtualChildCount()).toBeGreaterThan(0);

		const visibleLines = chat.render(118).join("\n");
		expect(visibleLines).toContain(`Step ${turnCount - 1}`);
		expect(visibleLines).toContain(`out-${turnCount - 1}-c`);
		expect(hydrateMs).toBeLessThan(150);
		expect(firstFrameMs).toBeLessThan(1000);
	});

	it("renders byte-identical full transcript on renderAll and preserves live pending tool calls", () => {
		initTheme("dark");
		const terminal = new SinkTerminal();
		const tui = new TUI(terminal as never);

		const messages: AgentMessage[] = [
			...makeTurnMessages(0),
			...makeTurnMessages(1),
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "pending-99", name: "bash", arguments: { command: "sleep 1" } }],
				api: "openai-responses",
				provider: "openai",
				model: "mock",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 99,
			},
		];
		const context: SessionContext = { messages, thinkingLevel: "off", model: null };

		const lazyChat = new ChatContainer();
		lazyChat.setPrefixSeed(40);
		const { host, pendingTools, setExpanded } = makeHost(lazyChat, tui);
		hydrateSessionContextToChat(host, context);

		expect(pendingTools.has("pending-99")).toBe(true);
		expect(pendingTools.get("pending-99")).toBeInstanceOf(ToolExecutionComponent);

		const eagerChat = new ChatContainer();
		for (let i = 0; i < 2; i++) {
			const [, asst, res] = makeTurnMessages(i);
			if (i > 0) eagerChat.addChild(lazyChat.children[3] as never);
			eagerChat.addChild(
				new UserMessageComponent(`Please inspect module ${i} and verify cache behavior.`, getMarkdownTheme()),
			);
			eagerChat.addChild(
				new AssistantMessageComponent(asst as AssistantMessage, false, getMarkdownTheme(), "Thinking..."),
			);
			const tool = new ToolExecutionComponent(
				"bash",
				`call-${i}`,
				{ command: `echo line-${i}` },
				{ showImages: false, imageWidthCells: 60 },
				undefined,
				tui,
				process.cwd(),
			);
			tool.setExpanded(false);
			tool.updateResult(res as ToolResultMessage);
			eagerChat.addChild(tool);
		}
		const pendingToolEager = new ToolExecutionComponent(
			"bash",
			"pending-99",
			{ command: "sleep 1" },
			{ showImages: false, imageWidthCells: 60 },
			undefined,
			tui,
			process.cwd(),
		);
		pendingToolEager.setExpanded(false);
		eagerChat.addChild(
			new AssistantMessageComponent(messages[6] as AssistantMessage, false, getMarkdownTheme(), "Thinking..."),
		);
		eagerChat.addChild(pendingToolEager);

		expect(lazyChat.renderAll(118)).toEqual(eagerChat.renderAll(118));

		const firstLazy = lazyChat.children[0];
		expect(unwrapMaterializedChild(firstLazy!)).toBeInstanceOf(UserMessageComponent);

		const freshChat = new ChatContainer();
		const fresh = makeHost(freshChat, tui);
		hydrateSessionContextToChat(fresh.host, { messages: makeTurnMessages(0), thinkingLevel: "off", model: null });
		fresh.setExpanded(true);
		for (const child of freshChat.children) {
			if (child instanceof LazyChatComponent) child.setExpanded(true);
		}
		expect(
			freshChat.children
				.filter((c): c is LazyChatComponent => c instanceof LazyChatComponent)
				.every((c) => !c.isMaterialized),
		).toBe(true);
		setExpanded(true);
	});
});
