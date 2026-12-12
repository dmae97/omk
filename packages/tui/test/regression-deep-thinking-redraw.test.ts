/**
 * Regression: after a long streamed block (deep thinking) scrolls past the viewport,
 * two ordinary events forced a clearing full redraw that re-emitted transcript rows:
 *
 * 1. A pinned overlay (status or files rail) was active and the frame shrank by a few
 *    rows (a tool preview collapsing to "Editing..."). The overlay was composited at the
 *    new, higher viewport start, so rows above the old viewport changed.
 * 2. WindowedContainer promoted frozen front segments into its virtual prefix inside
 *    render(). The next frame lost those rows from the front, every row index shifted,
 *    and the diff saw a change above the viewport.
 */

import assert from "node:assert";
import { describe, it } from "node:test";
import { type Component, TUI } from "../src/tui.ts";
import { WindowedContainer } from "../src/windowed-container.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class Lines implements Component {
	lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

function physicalTranscript(terminal: VirtualTerminal): string[] {
	const rows = terminal.getScrollBuffer().map((row) => row.trimEnd());
	while (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
	return rows;
}

describe("deep-thinking redraw regressions", () => {
	it("keeps differential rendering when a frame with a pinned overlay shrinks", async () => {
		const terminal = new VirtualTerminal(60, 10);
		const tui = new TUI(terminal);
		tui.setClearOnShrink(true);
		const thinking = new Lines(Array.from({ length: 40 }, (_, i) => `cot ${i}`));
		const preview = new Lines(["edit a.ts", "+ 1", "+ 2", "+ 3"]);
		tui.addChild(thinking);
		tui.addChild(preview);
		tui.showOverlay(new Lines(Array.from({ length: 10 }, () => "|rail")), {
			anchor: "top-right",
			width: 5,
			maxHeight: "100%",
			nonCapturing: true,
		});
		tui.start();
		await terminal.waitForRender();
		const before = tui.fullRedraws;

		preview.lines = ["edit a.ts", "Editing..."];
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, before, "a shrinking frame under an overlay must not full-redraw");
		const physical = physicalTranscript(terminal).map((row) => row.replace(/\s*\|rail$/, ""));
		assert.strictEqual(physical.filter((row) => row === "cot 30").length, 1, "transcript rows must not repeat");
		assert.ok(terminal.getViewport().some((row) => row.startsWith("Editing...")));
		tui.stop();
	});

	it("does not re-emit transcript rows when windowed history moves into the virtual prefix", async () => {
		const terminal = new VirtualTerminal(60, 10);
		const tui = new TUI(terminal);
		const chat = new WindowedContainer();
		chat.setLiveLineBudget(20);
		chat.setPrefixSeed(20);
		chat.addChild(new Lines(["session start"]));
		tui.addChild(chat);
		tui.start();
		await terminal.waitForRender();
		const before = tui.fullRedraws;

		for (let turn = 0; turn < 80; turn++) {
			chat.addChild(new Lines(Array.from({ length: 10 }, (_, i) => `t${turn}-${i}`)));
			tui.requestRender();
			await terminal.waitForRender();
		}

		assert.ok(chat.getVirtualChildCount() > 0, "history should move into the virtual prefix");
		assert.strictEqual(tui.fullRedraws, before, "virtual promotion must not full-redraw");
		const physical = physicalTranscript(terminal);
		assert.strictEqual(physical.filter((row) => row === "t5-0").length, 1, "transcript rows must not repeat");
		assert.strictEqual(physical.at(-1), "t79-9");
		tui.stop();
	});

	it("keeps prompt and side rail visible when content shrinks below prevViewportTop (clear/compaction/large CoT collapse)", async () => {
		const terminal = new VirtualTerminal(80, 10);
		const tui = new TUI(terminal);
		const chat = new Lines(Array.from({ length: 40 }, (_, i) => `turn ${i}`));
		const editor = new Lines(["> PROMPT_READY"]);
		tui.addChild(chat);
		tui.addChild(editor);
		tui.setLeftGutter(11);
		tui.showOverlay(new Lines(Array.from({ length: 10 }, (_, i) => (i === 0 ? "REPO · omk|" : `file-${i}    |`))), {
			anchor: "top-left",
			width: 11,
			maxHeight: "100%",
			nonCapturing: true,
			pinned: true,
		});
		tui.start();
		await terminal.waitForRender();
		assert.ok(tui.viewportTop >= 30, "initial viewport should scroll past 1 screen");

		// Simulate /clear, /new, compaction, or large CoT collapse (> height lines removed).
		chat.lines = ["Compacted summary"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.startsWith("REPO · omk|"), `left repo header must remain on row 0, got: ${viewport[0]}`);
		assert.ok(
			viewport.some((row) => row.includes("PROMPT_READY")),
			`prompt must stay visible after large shrink, got:\n${viewport.join("\n")}`,
		);
		assert.ok(
			viewport.some((row) => row.includes("Compacted summary")),
			"compacted content must be visible after large shrink",
		);
		tui.stop();
	});

	it("preserves pinned overlays across hideOverlay() and hideOverlaysExcept() while popping transient overlays", async () => {
		const terminal = new VirtualTerminal(80, 10);
		const tui = new TUI(terminal);
		tui.addChild(new Lines(["> editor"]));
		const pinnedHandle = tui.showOverlay(new Lines(["PINNED_REPO"]), {
			anchor: "top-left",
			width: 11,
			nonCapturing: true,
			pinned: true,
		});
		tui.showOverlay(new Lines(["MODAL_DIALOG"]), { width: 14 });
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().join("\n").includes("MODAL_DIALOG"));
		assert.ok(terminal.getViewport().join("\n").includes("PINNED_REPO"));

		// First hideOverlay pops the transient modal; subsequent calls must never evict pinned chrome.
		tui.hideOverlay();
		tui.hideOverlay();
		tui.hideOverlay();
		await terminal.waitForRender();
		let screen = terminal.getViewport().join("\n");
		assert.ok(!screen.includes("MODAL_DIALOG"), "transient modal must be popped");
		assert.ok(screen.includes("PINNED_REPO"), "pinned overlay must survive stray hideOverlay()");

		// hideOverlaysExcept() also pops transient overlays while preserving pinned chrome.
		tui.showOverlay(new Lines(["SECOND_MODAL"]), { width: 14 });
		await terminal.waitForRender();
		tui.hideOverlaysExcept();
		await terminal.waitForRender();
		screen = terminal.getViewport().join("\n");
		assert.ok(!screen.includes("SECOND_MODAL"), "transient overlay popped by hideOverlaysExcept");
		assert.ok(screen.includes("PINNED_REPO"), "pinned overlay preserved by hideOverlaysExcept");

		// Explicit handle.hide() still removes the pinned overlay cleanly.
		pinnedHandle.hide();
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().join("\n").includes("PINNED_REPO"));
		tui.stop();
	});
});
