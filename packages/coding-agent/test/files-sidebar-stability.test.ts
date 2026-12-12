import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Text, TUI } from "omk-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { FilesSidebarModel } from "../src/modes/interactive/components/files-sidebar-model.ts";
import { setupFilesSidebar } from "../src/modes/interactive/files-sidebar-setup.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { handleOmkHeaderMouseClick } from "../src/modes/interactive/todos-visibility.ts";
import { TtyStderrGuard } from "../src/modes/interactive/tty-stderr-guard.ts";

describe("FilesSidebar and TUI stability regressions", () => {
	const tempDirs: string[] = [];

	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	it("ignores phantom row-1 header chip clicks when chat has scrolled past viewportTop 0", async () => {
		let filesToggles = 0;
		let todosToggles = 0;
		// Header visible -> row 1 Files chip toggles sidebar.
		expect(
			handleOmkHeaderMouseClick(
				34,
				1,
				29,
				80,
				30,
				"open",
				() => {
					filesToggles += 1;
				},
				() => {
					todosToggles += 1;
				},
				true,
			),
		).toBe(true);
		expect(filesToggles).toBe(1);

		// Header scrolled off screen -> row 1 click must NOT toggle files or todos.
		expect(
			handleOmkHeaderMouseClick(
				34,
				1,
				29,
				80,
				30,
				"open",
				() => {
					filesToggles += 1;
				},
				() => {
					todosToggles += 1;
				},
				false,
			),
		).toBe(false);
		expect(filesToggles).toBe(1);
		expect(todosToggles).toBe(0);

		// End-to-end TUI check: after transcript exceeds 1 screen, clicking row 1 col 34 keeps sidebar open.
		const root = mkdtempSync(join(tmpdir(), "omk-sidebar-scroll-"));
		tempDirs.push(root);
		writeFileSync(join(root, "README.md"), "# demo\n");
		const terminal = new VirtualTerminal(130, 24);
		const tui = new TUI(terminal);
		for (let i = 0; i < 40; i++) tui.addChild(new Text(`transcript row ${i}`, 0, 0));
		const editor = { invalidate() {}, render: (w: number) => ["> editor".padEnd(w)] };
		tui.addChild(editor);

		const ctrl = setupFilesSidebar({
			ui: tui,
			settingsManager: SettingsManager.inMemory({ showFilesSidebar: true }),
			getCwd: () => root,
			getEditor: () => editor,
			insertTextIntoEditor: () => {},
		});
		tui.start();
		await new Promise((r) => setTimeout(r, 25));
		await terminal.flush();
		expect(tui.viewportTop).toBeGreaterThan(0);
		expect(ctrl.model.getMode()).toBe("open");

		// Click row 1 column 34 (where the header chip used to be at viewportTop === 0)
		terminal.sendInput("\x1b[<0;34;1M");
		terminal.sendInput("\x1b[<0;34;1m");
		await new Promise((r) => setTimeout(r, 20));
		await terminal.flush();
		expect(ctrl.model.getMode()).toBe("open");

		// Stray hideOverlay() must not evict pinned FilesSidebar overlay.
		tui.hideOverlay();
		tui.hideOverlay();
		tui.requestRender();
		await new Promise((r) => setTimeout(r, 25));
		await terminal.flush();
		expect(terminal.getViewport()[0]).toContain("REPO");
		tui.stop();
	});

	it("recovers automatically after a transient root directory read error", () => {
		const base = mkdtempSync(join(tmpdir(), "omk-sidebar-recover-"));
		tempDirs.push(base);
		const missingRoot = join(base, "worktree-being-created");

		let nowMs = 1_000;
		const model = new FilesSidebarModel(missingRoot, "open", 28, () => nowMs);
		expect(model.getVisibleRows()).toEqual([]);
		expect(model.getErrorMessage()).toBeTruthy();

		// Create the directory after startup (simulates transient worktree/checkout swap).
		mkdirSync(missingRoot, { recursive: true });
		writeFileSync(join(missingRoot, "recovered.ts"), "export const ok = true;\n");

		// Within cooldown -> does not hammer filesystem synchronously on every render frame.
		nowMs += 1_000;
		expect(model.getVisibleRows()).toEqual([]);

		// Past cooldown -> automatically reloads and recovers files without manual refresh.
		nowMs += 5_000;
		const recovered = model.getVisibleRows();
		expect(recovered.map((row) => row.entry.name)).toEqual(["recovered.ts"]);
		expect(model.getErrorMessage()).toBeNull();
	});

	it("intercepts stray TTY stderr writes while active and restores raw writes on release", () => {
		const rawWrites: string[] = [];
		const fakeStream = {
			isTTY: true,
			write(chunk: string | Uint8Array, cb?: (err?: Error | null) => void): boolean {
				rawWrites.push(String(chunk));
				if (typeof cb === "function") cb(null);
				return true;
			},
		};

		const guard = new TtyStderrGuard(fakeStream as unknown as NodeJS.WriteStream);
		expect(guard.install()).toBe(true);

		fakeStream.write("Warning: background warning\n");
		fakeStream.write("Error: stray log\n");
		expect(rawWrites).toEqual([]);
		expect(guard.getBufferedEntries()).toEqual(["Warning: background warning\n", "Error: stray log\n"]);

		guard.uninstall();
		fakeStream.write("fatal crash after stop\n");
		expect(rawWrites).toEqual(["fatal crash after stop\n"]);

		// Non-TTY streams are left untouched so stderr redirection/pipes work unchanged.
		const pipeWrites: string[] = [];
		const pipeStream = {
			isTTY: false,
			write(chunk: string | Uint8Array): boolean {
				pipeWrites.push(String(chunk));
				return true;
			},
		};
		const pipeGuard = new TtyStderrGuard(pipeStream as unknown as NodeJS.WriteStream);
		expect(pipeGuard.install()).toBe(false);
		pipeStream.write("piped stderr\n");
		expect(pipeWrites).toEqual(["piped stderr\n"]);
	});
});
