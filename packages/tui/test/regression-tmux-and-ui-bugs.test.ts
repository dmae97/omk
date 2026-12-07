import assert from "node:assert";
import { describe, it, mock } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { Input } from "../src/components/input.ts";
import { Markdown } from "../src/components/markdown.ts";
import { SelectList } from "../src/components/select-list.ts";
import { SettingsList } from "../src/components/settings-list.ts";
import { isKeyRelease, isKeyRepeat, matchesKey, setKittyProtocolActive } from "../src/keys.ts";
import { ProcessTerminal } from "../src/terminal.ts";
import { probeTmuxHyperlinks } from "../src/tmux-hyperlinks.ts";
import { type Component, CURSOR_MARKER, isFocusable, TUI } from "../src/tui.ts";
import { extractSegments, visibleWidth, wrapTextWithAnsi } from "../src/utils.ts";
import { defaultEditorTheme, defaultMarkdownTheme, defaultSelectListTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class CapturingTerminal extends VirtualTerminal {
	writes: string[] = [];
	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
}

class StaticLines implements Component {
	lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(): string[] {
		return [...this.lines];
	}
	invalidate(): void {}
}

describe("TMUX & UI/UX bug regressions", () => {
	it("Bug 1: closes late-response window immediately on Primary DA and after bounded silent grace", () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const terminal = new ProcessTerminal();
		const received: string[] = [];
		let dataHandler: ((data: string) => void) | undefined;
		const prevWrite = process.stdout.write;
		const prevOn = process.stdin.on;
		process.stdout.write = (() => true) as typeof process.stdout.write;
		process.stdin.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
			if (event === "data") dataHandler = listener as (data: string) => void;
			return process.stdin;
		}) as typeof process.stdin.on;

		try {
			const priv = terminal as unknown as {
				inputHandler?: (data: string) => void;
				queryAndEnableKittyProtocol(): void;
			};
			priv.inputHandler = (data) => received.push(data);
			priv.queryAndEnableKittyProtocol();

			// tmux Primary DA completes negotiation immediately.
			dataHandler?.("\x1b[?1;2c");
			assert.strictEqual(terminal.kittyProtocolActive, false);

			// Alt+[ must flush on StdinBuffer's 10ms timeout without 150ms negotiation trap.
			dataHandler?.("\x1b[");
			mock.timers.tick(20);
			assert.deepStrictEqual(received, ["\x1b["]);

			// Following "?1u" must arrive as normal text and never flip kittyProtocolActive.
			dataHandler?.("?1u");
			assert.strictEqual(terminal.kittyProtocolActive, false);
			assert.deepStrictEqual(received, ["\x1b[", "?", "1", "u"]);
		} finally {
			terminal.stop();
			process.stdout.write = prevWrite;
			process.stdin.on = prevOn;
			setKittyProtocolActive(false);
			mock.timers.reset();
		}
	});

	it("Bug 2: keeps overlay borders aligned across Hangul/CJK rows at odd column offsets", async () => {
		const seg = extractSegments("가나다라마바사아자차", 5, 15, 5, true, true);
		assert.strictEqual(seg.before, "가나");
		assert.strictEqual(seg.beforeWidth, 4);
		assert.strictEqual(seg.after, " 자차");
		assert.strictEqual(seg.afterWidth, 5);

		const terminal = new VirtualTerminal(20, 4);
		const tui = new TUI(terminal);
		tui.addChild(new StaticLines(["가나다라마바사아자차", "abcdefghij0123456789"]));
		tui.showOverlay(new StaticLines(["+--------+", "| OVERLY |"]), { width: 10, row: 0, col: 5 });
		tui.start();
		try {
			await terminal.waitForRender();
			const viewport = terminal.getViewport();
			assert.strictEqual(viewport[0], "가나 +--------+ 자차");
			assert.strictEqual(viewport[1], "abcde| OVERLY |56789");
		} finally {
			tui.stop();
		}
	});

	it("Bug 3: strips CURSOR_MARKER even when located above the visible viewport", async () => {
		const terminal = new CapturingTerminal(20, 3);
		const tui = new TUI(terminal);
		tui.addChild(new StaticLines([`edit${CURSOR_MARKER}here`, "row1", "row2", "row3", "row4"]));
		tui.start();
		try {
			await terminal.waitForRender();
			assert.strictEqual(terminal.writes.join("").includes(CURSOR_MARKER), false);
		} finally {
			tui.stop();
		}
	});

	it("Bug 4: Input accepts modifyOtherKeys printable keys, sanitizes pastes, and fits width 1", () => {
		const input = new Input();
		input.handleInput("\x1b[27;2;69~");
		input.handleInput("\x1b[27;2;32~");
		assert.strictEqual(input.getValue(), "E ");

		input.setValue("");
		input.handleInput("\x1b[200~\x1b[31mred\x1b[106;5u\x9b2J\x7f!\x1b[201~");
		assert.strictEqual(input.getValue(), "red!");

		const narrow = input.render(1);
		assert.ok(visibleWidth(narrow[0]!) <= 1);
	});

	it("Bug 5: Editor sanitizes xterm modifyOtherKeys paste, ANSI CSI tails, DEL, and 8-bit C1 controls", () => {
		const tui = new TUI(new VirtualTerminal(40, 10));
		const editor = new Editor(tui, defaultEditorTheme);
		editor.handleInput("\x1b[200~hello\x1b[27;5;106~world\x1b[31mred\x9b2J\x7f\x1b[201~");
		assert.strictEqual(editor.getText(), "hello\nworldred");

		editor.setText("");
		editor.handleInput("\x7f");
		editor.handleInput("\x9b");
		editor.handleInput("ok");
		assert.strictEqual(editor.getText(), "ok");
	});

	it("Bug 6: ResizeResync snapshots base lines before in-place line-reset mutation", async () => {
		const terminal = new VirtualTerminal(30, 4);
		const tui = new TUI(terminal);
		const content = new StaticLines(Array.from({ length: 10 }, (_, i) => `row-${i}`));
		tui.addChild(content);
		tui.start();
		try {
			await terminal.waitForRender();
			tui.showOverlay(new StaticLines(["[overlay]"]), { width: 9, row: 0, col: 0, nonCapturing: true });
			terminal.resize(30, 3);
			await terminal.waitForRender();
			const detail = (tui as unknown as { resizeResync: { detail: string } }).resizeResync.detail;
			assert.ok(
				!detail.includes("changed=0"),
				`expected unchanged base rows not to trigger changed=0, got: ${detail}`,
			);
		} finally {
			tui.stop();
		}
	});

	it("Bug 7 & 11.1: matchesKey handles shift+super accurately and isKeyRelease/isKeyRepeat require CSI", () => {
		setKittyProtocolActive(true);
		try {
			assert.strictEqual(matchesKey("K", "shift+super+k"), false);
			assert.strictEqual(matchesKey("\x1b[107;2u", "shift+super+k"), false);
			assert.strictEqual(matchesKey("\x1b[107;10u", "shift+super+k"), true);

			assert.strictEqual(isKeyRelease("\x1b[1;1:3P"), true);
			assert.strictEqual(isKeyRelease("\x1b[1;1:3S"), true);
			assert.strictEqual(isKeyRelease("90:62:3F:A5"), false);
			assert.strictEqual(isKeyRepeat("\x1b[1;1:2Q"), true);
			assert.strictEqual(isKeyRepeat("10:22:2F:B1"), false);
		} finally {
			setKittyProtocolActive(false);
		}
	});

	it("Bug 8: breakLongWord avoids blank line at width 1 and narrow Korean markdown tables stay within width", () => {
		assert.deepStrictEqual(wrapTextWithAnsi("한", 1), ["한"]);

		const md = new Markdown(
			"| 항목 | 상태 | 설명 | 비고 | 기타 |\n|---|---|---|---|---|\n| 한글 | 완료 | 테스트 | 있음 | 추가 |",
			0,
			0,
			defaultMarkdownTheme,
		);
		const rendered = md.render(22);
		for (const line of rendered) {
			assert.ok(visibleWidth(line) <= 22, `table line exceeds width 22: ${JSON.stringify(line)}`);
		}
		assert.ok(!rendered.some((line) => /^│\s+│\s+│/.test(line.replace(/\x1b\[[0-9;]*m/g, ""))));
	});

	it("Bug 9.1: probeTmuxHyperlinks returns false immediately when TMUX is unset", () => {
		assert.strictEqual(probeTmuxHyperlinks(undefined, { TERM: "tmux-256color" }), false);
	});

	it("Bug 10: SettingsList implements Focusable and SelectList/SettingsList handle empty/narrow widths safely", () => {
		const settingsTheme = {
			label: (t: string) => t,
			value: (t: string) => t,
			description: (t: string) => t,
			cursor: "> ",
			hint: (t: string) => t,
		};
		const settings = new SettingsList(
			[],
			5,
			settingsTheme,
			() => {},
			() => {},
			{ enableSearch: true },
		);
		assert.strictEqual(isFocusable(settings), true);
		settings.focused = true;
		const settingsLines = settings.render(12);
		assert.ok(settingsLines.some((line) => line.includes(CURSOR_MARKER)));
		for (const line of settingsLines) {
			assert.ok(visibleWidth(line) <= 12, `SettingsList overflow: ${JSON.stringify(line)}`);
		}

		const select = new SelectList([], 5, defaultSelectListTheme);
		select.handleInput("\x1b[A");
		select.handleInput("\x1b[B");
		assert.strictEqual(select.getSelectedItem(), null);
		const emptyLines = select.render(10);
		assert.ok(visibleWidth(emptyLines[0]!) <= 10);

		const narrowSelect = new SelectList([{ value: "a", label: "alpha" }], 5, defaultSelectListTheme);
		for (const line of narrowSelect.render(1)) {
			assert.ok(visibleWidth(line) <= 1);
		}
	});

	it("Bug 11.2: clearing from 3 lines down to 0 clears exactly 3 rows, not 4", async () => {
		const terminal = new CapturingTerminal(20, 6);
		const tui = new TUI(terminal);
		const content = new StaticLines(["line0", "line1", "line2"]);
		tui.addChild(content);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.writes = [];
			content.lines = [];
			tui.requestRender();
			await terminal.waitForRender();
			const clearWrite = terminal.writes.join("");
			const clearCount = (clearWrite.match(/\x1b\[2K/g) ?? []).length;
			assert.strictEqual(clearCount, 3, `expected 3 row clears, got ${clearCount}: ${JSON.stringify(clearWrite)}`);
		} finally {
			tui.stop();
		}
	});
});
