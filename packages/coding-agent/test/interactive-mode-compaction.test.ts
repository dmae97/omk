import { fauxAssistantMessage } from "omk-ai";
import { describe, expect, test, vi } from "vitest";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createHarness } from "./suite/harness.ts";

describe("InteractiveMode compaction events", () => {
	test("/compact refuses to pay for a summary of nothing on a short session", async () => {
		const harness = await createHarness();
		try {
			harness.sessionManager.appendMessage({ role: "user", content: "say hi", timestamp: 1 });
			harness.sessionManager.appendMessage(fauxAssistantMessage("hi", { timestamp: 2 }));
			harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
			const fakeThis = {
				session: harness.session,
				sessionManager: harness.sessionManager,
				showWarning: vi.fn(),
				statusContainer: { clear: vi.fn() },
				loadingAnimation: undefined,
			};
			const handleCompactCommand = Reflect.get(InteractiveMode.prototype, "handleCompactCommand") as (
				this: typeof fakeThis,
				customInstructions?: string,
			) => Promise<void>;

			await handleCompactCommand.call(fakeThis);

			expect(fakeThis.showWarning).toHaveBeenCalledWith(expect.stringContaining("Nothing to compact"));
			expect(harness.faux.state.callCount).toBe(0);
			expect(harness.sessionManager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
		} finally {
			harness.cleanup();
		}
	});

	test("rebuilds chat and appends a synthetic compaction summary at the bottom", async () => {
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			autoCompactionLoader: undefined,
			defaultEditor: {},
			statusContainer: { clear: vi.fn() },
			chatContainer: { clear: vi.fn() },
			rebuildChatFromMessages: vi.fn(),
			addMessageToChat: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			settingsManager: { getShowTerminalProgress: () => false },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};

		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: {
				type: "compaction_end";
				reason: "manual" | "threshold" | "overflow";
				result: { tokensBefore: number; summary: string } | undefined;
				aborted: boolean;
				willRetry: boolean;
				errorMessage?: string;
			},
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: {
				tokensBefore: 123,
				summary: "summary",
			},
			aborted: false,
			willRetry: false,
		});

		expect(fakeThis.chatContainer.clear).toHaveBeenCalledTimes(1);
		expect(fakeThis.rebuildChatFromMessages).toHaveBeenCalledTimes(1);
		expect(fakeThis.addMessageToChat).toHaveBeenCalledTimes(1);
		expect(fakeThis.addMessageToChat).toHaveBeenCalledWith(
			expect.objectContaining({
				role: "compactionSummary",
				tokensBefore: 123,
				summary: "summary",
			}),
		);
		expect(fakeThis.flushCompactionQueue).toHaveBeenCalledWith();
	});

	test("renders manual cancellation once as a status instead of an error", async () => {
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			autoCompactionLoader: undefined,
			defaultEditor: {},
			statusContainer: { clear: vi.fn() },
			showError: vi.fn(),
			showStatus: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			settingsManager: { getShowTerminalProgress: () => false },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: {
				type: "compaction_end";
				reason: "manual";
				result: undefined;
				aborted: true;
				willRetry: false;
			},
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: undefined,
			aborted: true,
			willRetry: false,
		});

		expect(fakeThis.showStatus).toHaveBeenCalledOnce();
		expect(fakeThis.showStatus).toHaveBeenCalledWith("Compaction cancelled");
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("flushes queued follow-up and steering through prompt() with their delivery mode", async () => {
		const fakeThis = {
			compactionQueuedMessages: [
				{ text: "queued follow-up", mode: "followUp" },
				{ text: "queued steer", mode: "steer" },
			],
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
			isExtensionCommand: () => false,
			session: {
				clearQueue: vi.fn(),
				prompt: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
				steer: vi.fn().mockResolvedValue(undefined),
			},
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { readonly willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: true });

		expect(fakeThis.compactionQueuedMessages).toEqual([]);
		expect(fakeThis.session.prompt).toHaveBeenNthCalledWith(1, "queued follow-up", { streamingBehavior: "followUp" });
		expect(fakeThis.session.prompt).toHaveBeenNthCalledWith(2, "queued steer", { streamingBehavior: "steer" });
		expect(fakeThis.session.followUp).not.toHaveBeenCalled();
		expect(fakeThis.session.steer).not.toHaveBeenCalled();
	});
});
