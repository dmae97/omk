import { type Component, TUI } from "omk-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import {
	computeCopyViewport,
	extractSelectedText,
	mapMouseToBodyDrag,
	parseSgrMouseEvent,
	renderHighlightedBodyRow,
} from "../src/modes/interactive/components/transcript-copy-model.ts";
import {
	COPY_MOUSE_OFF,
	COPY_MOUSE_ON,
	TranscriptCopyView,
} from "../src/modes/interactive/components/transcript-copy-view.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

class StaticLines implements Component {
	private readonly lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

describe("transcript copy model", () => {
	it("parses SGR mouse press, drag motion, wheel, and release sequences", () => {
		expect(parseSgrMouseEvent("\x1b[<0;5;3M")).toEqual({
			button: 0,
			col: 5,
			row: 3,
			release: false,
			motion: false,
		});
		expect(parseSgrMouseEvent("\x1b[<32;8;10M")).toEqual({
			button: 32,
			col: 8,
			row: 10,
			release: false,
			motion: true,
		});
		expect(parseSgrMouseEvent("\x1b[<0;8;10m")).toEqual({
			button: 0,
			col: 8,
			row: 10,
			release: true,
			motion: false,
		});
		expect(parseSgrMouseEvent("plain")).toBeUndefined();
	});

	it("requests downward auto-scroll when dragging onto or past the bottom body boundary", () => {
		const vp = computeCopyViewport(10, 2, 2);
		expect(vp.bodyRows).toBe(6);
		expect(vp.bodyTopRow1).toBe(3);
		expect(vp.bodyBottomRow1).toBe(8);

		const lines = Array.from({ length: 30 }, (_, i) => `line-${i}`);
		const atEdge = mapMouseToBodyDrag(4, 8, vp, 0, lines, true);
		expect(atEdge.scrollDir).toBe(1);
		expect(atEdge.scrollStep).toBe(1);

		const belowBody = mapMouseToBodyDrag(4, 10, vp, 0, lines, true);
		expect(belowBody.scrollDir).toBe(1);
		expect(belowBody.scrollStep).toBe(2);
		expect(belowBody.line).toBe(5);
	});

	it("slices Korean wide characters cleanly by display column", () => {
		const lines = ["한글 본문 복사 테스트", "둘째 줄 확인"];
		const text = extractSelectedText(lines, {
			start: { line: 0, col: 5 },
			end: { line: 1, col: 4 },
		});
		expect(text).toBe("본문 복사 테스트\n둘째");
	});
});

describe("TranscriptCopyView", () => {
	it("auto-scrolls downward on drag past the body edge and copies clean body lines", async () => {
		vi.useFakeTimers();
		const bodyLines = Array.from({ length: 30 }, (_, i) => `BODY_LINE_${String(i).padStart(2, "0")}`);
		const terminalWrites: string[] = [];
		const copied: string[] = [];
		const renders = vi.fn();

		const view = new TranscriptCopyView({
			getLines: () => bodyLines,
			getTerminalRows: () => 10,
			onCopy: (text) => {
				copied.push(text);
			},
			onClose: vi.fn(),
			requestRender: renders,
			writeTerminal: (seq) => terminalWrites.push(seq),
		});

		view.activate();
		expect(terminalWrites).toContain(COPY_MOUSE_ON);

		// Render once, then jump to top so there are lines below the viewport to scroll into.
		view.render(60);
		view.handleInput("g");
		expect(view.getScrollOffset()).toBe(0);

		// Press at body top row (1-based row 3 => line 0, col 0).
		view.handleInput("\x1b[<0;1;3M");
		// Drag into row 10 (below bodyBottomRow1=8, where prompt/footer would live).
		view.handleInput("\x1b[<32;12;10M");
		const afterFirstDrag = view.getScrollOffset();
		expect(afterFirstDrag).toBeGreaterThan(0);

		// Holding the mouse past the bottom edge continues auto-scrolling downward.
		vi.advanceTimersByTime(180);
		expect(view.getScrollOffset()).toBeGreaterThan(afterFirstDrag);

		// Release finalizes and copies only body lines (never footer or prompt chrome).
		view.handleInput("\x1b[<0;12;10m");
		expect(copied).toHaveLength(1);
		expect(copied[0]).toContain("BODY_LINE_00");
		expect(copied[0]).toContain("BODY_LINE_08");
		expect(copied[0]).not.toContain("BODY COPY");

		view.dispose();
		expect(terminalWrites.at(-1)).toBe(COPY_MOUSE_OFF);
	});

	it("scrolls downward with keyboard visual selection and copies on y", () => {
		const bodyLines = Array.from({ length: 20 }, (_, i) => `ROW_${i}`);
		const copied: string[] = [];
		const onClose = vi.fn();

		const view = new TranscriptCopyView({
			getLines: () => bodyLines,
			getTerminalRows: () => 8,
			onCopy: (text) => {
				copied.push(text);
			},
			onClose,
			requestRender: vi.fn(),
			writeTerminal: vi.fn(),
		});

		view.render(50);
		view.handleInput("g");
		expect(view.getScrollOffset()).toBe(0);

		// Start visual range at ROW_0 and move down 6 rows (past 4-row body viewport).
		view.handleInput(" ");
		for (let i = 0; i < 6; i++) view.handleInput("j");
		expect(view.getScrollOffset()).toBe(3);

		view.handleInput("y");
		expect(onClose).toHaveBeenCalledOnce();
		expect(copied[0]).toBe("ROW_0\nROW_1\nROW_2\nROW_3\nROW_4\nROW_5\nROW_6");
	});

	it("renders an opaque full-viewport overlay that never overlaps or leaks the prompt editor", async () => {
		const terminal = new VirtualTerminal(60, 12);
		const tui = new TUI(terminal);
		const promptMarker = "PROMPT_BOX > draft text";
		tui.addChild(new StaticLines(Array.from({ length: 20 }, (_, i) => `TRANSCRIPT_${i}`)));
		tui.addChild(new StaticLines(["─".repeat(60), promptMarker, "─".repeat(60)]));
		tui.start();
		await terminal.waitForRender();

		expect(terminal.getViewport().some((row) => row.includes(promptMarker))).toBe(true);

		const writes: string[] = [];
		let handle: ReturnType<TUI["showOverlay"]> | undefined;
		const view = new TranscriptCopyView({
			getLines: () => Array.from({ length: 20 }, (_, i) => `TRANSCRIPT_${i}`),
			getTerminalRows: () => terminal.rows,
			onCopy: vi.fn(),
			onClose: () => {
				view.dispose();
				handle?.hide();
				tui.requestRender();
			},
			requestRender: () => tui.requestRender(),
			writeTerminal: (seq) => writes.push(seq),
		});

		handle = tui.showOverlay(view, {
			anchor: "top-left",
			row: 0,
			col: 0,
			width: "100%",
			maxHeight: "100%",
		});
		view.activate();
		tui.requestRender();
		await terminal.waitForRender();

		const copyViewport = terminal.getViewport();
		expect(copyViewport.some((row) => row.includes("BODY COPY"))).toBe(true);
		expect(copyViewport.some((row) => row.includes("TRANSCRIPT_19"))).toBe(true);
		expect(copyViewport.some((row) => row.includes(promptMarker))).toBe(false);

		// Closing via q disables mouse tracking and restores the prompt box cleanly.
		view.handleInput("q");
		await terminal.waitForRender();
		expect(writes).toContain(COPY_MOUSE_OFF);
		expect(terminal.getViewport().some((row) => row.includes(promptMarker))).toBe(true);

		tui.stop();
	});

	it("preserves CJK graphemes when selection lands on trailing wide-char cells and accepts negative SGR coords", () => {
		const row = renderHighlightedBodyRow(
			"한글",
			"한글",
			0,
			{ start: { line: 0, col: 1 }, end: { line: 0, col: 3 } },
			null,
			10,
		);
		expect(row).toContain("\x1b[7m한글\x1b[0m");
		expect(row.replace(/\x1b\[[0-9;]*m/g, "").trim()).toBe("한글");
		expect(extractSelectedText(["한글"], { start: { line: 0, col: 1 }, end: { line: 0, col: 3 } })).toBe("한글");
		expect(parseSgrMouseEvent("\x1b[<32;-1;0M")).toEqual({
			button: 32,
			col: -1,
			row: 0,
			release: false,
			motion: true,
		});
	});
});
