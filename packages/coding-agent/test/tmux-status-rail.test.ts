import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxStatusRail } from "../src/modes/interactive/tmux-status-rail.ts";

const rails: TmuxStatusRail[] = [];
afterEach(() => {
	for (const rail of rails.splice(0)) rail.dispose();
	vi.useRealTimers();
});

describe("tmux status rail ownership", () => {
	it("restores width after a resize and falls back when the viewer heartbeat stops", () => {
		vi.useFakeTimers();
		const runTmux = vi.fn(() => "%8");
		const closed = vi.fn();
		const rail = new TmuxStatusRail(() => ["Session"], { pane: "%7", runTmux, onClose: closed });
		rails.push(rail);
		rail.start();
		const framePath = rail.framePath!;
		writeFileSync(join(dirname(framePath), "size.json"), JSON.stringify({ columns: 20, rows: 24, at: Date.now() }));
		vi.advanceTimersByTime(1000);
		expect(runTmux).toHaveBeenCalledWith(["resize-pane", "-t", "%8", "-x", "40"]);
		vi.advanceTimersByTime(6000);
		expect(rail.active).toBe(false);
		expect(existsSync(framePath)).toBe(false);
		expect(closed).toHaveBeenCalledOnce();
	});

	it("drains an owned pane if its first frame cannot render", () => {
		const runTmux = vi.fn(() => "%8");
		const rail = new TmuxStatusRail(
			() => {
				throw new Error("render failed");
			},
			{ pane: "%7", runTmux },
		);
		rails.push(rail);
		expect(rail.start()).toBe(false);
		expect(rail.active).toBe(false);
		expect(runTmux).toHaveBeenLastCalledWith(["kill-pane", "-t", "%8"]);
	});

	it("uses a separate unfocused pane and removes only its own pane and private frame", () => {
		const commands: string[][] = [];
		const rail = new TmuxStatusRail(() => ["Session", "model  test"], {
			pane: "%7",
			runTmux: (args) => {
				commands.push(args);
				return "%8\n";
			},
		});
		rails.push(rail);
		expect(rail.start()).toBe(true);
		expect(rail.active).toBe(true);
		const split = commands.find((args) => args[0] === "split-window")!;
		expect(split).toContain("-d");
		expect(split.slice(split.indexOf("-t"), split.indexOf("-t") + 2)).toEqual(["-t", "%7"]);
		const framePath = rail.framePath!;
		expect(JSON.parse(readFileSync(framePath, "utf8")).lines).toEqual(["Session", "model  test"]);
		expect(statSync(framePath).mode & 0o777).toBe(0o600);
		expect(statSync(dirname(framePath)).mode & 0o777).toBe(0o700);
		rail.dispose();
		expect(commands.at(-1)).toEqual(["kill-pane", "-t", "%8"]);
		expect(existsSync(framePath)).toBe(false);
		expect(rail.active).toBe(false);
	});

	it("keeps frames in the runtime directory and falls back to tmpdir when it is unusable", () => {
		const runtime = mkdtempSync(join(tmpdir(), "omk-rail-runtime-"));
		const start = () => {
			const rail = new TmuxStatusRail(() => ["x"], { pane: "%7", runTmux: () => "%8" });
			rails.push(rail);
			expect(rail.start()).toBe(true);
			return dirname(dirname(rail.framePath!));
		};
		try {
			vi.stubEnv("XDG_RUNTIME_DIR", runtime);
			expect(start()).toBe(runtime);
			vi.stubEnv("XDG_RUNTIME_DIR", join(runtime, "missing"));
			expect(start()).toBe(tmpdir());
		} finally {
			for (const rail of rails.splice(0)) rail.dispose();
			vi.unstubAllEnvs();
			rmSync(runtime, { recursive: true, force: true });
		}
	});

	it("leaves the native rail available when tmux cannot split", () => {
		const rail = new TmuxStatusRail(() => [], {
			pane: "%7",
			runTmux: () => {
				throw new Error("too small");
			},
		});
		rails.push(rail);
		expect(rail.start()).toBe(false);
		expect(rail.active).toBe(false);
		expect(rail.framePath).toBeUndefined();
	});

	it("does not split twice, restart after disposal, or accept a foreign pane target", () => {
		const runTmux = vi.fn(() => "%8");
		const rail = new TmuxStatusRail(() => [], { pane: "%7", runTmux });
		rails.push(rail);
		rail.start();
		rail.start();
		expect(runTmux).toHaveBeenCalledTimes(1);
		rail.dispose();
		expect(rail.start()).toBe(false);
		const invalid = new TmuxStatusRail(() => [], { pane: "other:0", runTmux });
		rails.push(invalid);
		expect(invalid.start()).toBe(false);
	});

	it("passes direct argv after -- and avoids repeated or fatal resize-pane calls when narrow", () => {
		vi.useFakeTimers();
		const commands: string[][] = [];
		const rail = new TmuxStatusRail(() => ["Session"], {
			pane: "%7",
			runTmux: (args) => {
				commands.push(args);
				if (args[0] === "resize-pane") throw new Error("pane cannot grow");
				return "%8";
			},
		});
		rails.push(rail);
		expect(rail.start()).toBe(true);
		const split = commands.find((args) => args[0] === "split-window")!;
		expect(split).toContain("--");
		expect(split[split.indexOf("--") + 1]).toBe(process.execPath);

		const framePath = rail.framePath!;
		writeFileSync(join(dirname(framePath), "size.json"), JSON.stringify({ columns: 20, rows: 24, at: Date.now() }));
		vi.advanceTimersByTime(1000);
		writeFileSync(join(dirname(framePath), "size.json"), JSON.stringify({ columns: 20, rows: 24, at: Date.now() }));
		vi.advanceTimersByTime(1000);
		expect(rail.active).toBe(true);
		expect(commands.filter((args) => args[0] === "resize-pane")).toHaveLength(1);
	});

	const hasTmux = (() => {
		try {
			execFileSync("tmux", ["-V"], { stdio: "ignore", timeout: 1000 });
			return true;
		} catch {
			return false;
		}
	})();

	it.skipIf(!hasTmux)("runs end-to-end inside a real isolated tmux server and cleans up on dispose", async () => {
		const socket = `omk-rail-test-${process.pid}-${Date.now()}`;
		const tmuxTmpDir = mkdtempSync(join(tmpdir(), "omk-tmux-rail-test-"));
		chmodSync(tmuxTmpDir, 0o700);
		const tmuxEnv = { ...process.env, TMUX_TMPDIR: tmuxTmpDir };
		const tmux = (args: string[]) =>
			execFileSync("tmux", ["-L", socket, ...args], {
				encoding: "utf8",
				timeout: 3000,
				env: tmuxEnv,
				stdio: ["ignore", "pipe", "pipe"],
			});
		try {
			tmux(["new-session", "-d", "-s", "s", "-x", "140", "-y", "32", "sleep 15"]);
			const ownerPane = tmux(["display-message", "-p", "#{pane_id}"]).trim();
			const rail = new TmuxStatusRail(() => ["Session", "model  real-tmux"], { pane: ownerPane, runTmux: tmux });
			rails.push(rail);
			expect(rail.start()).toBe(true);
			expect(rail.active).toBe(true);
			const panesAfterStart = tmux(["list-panes", "-F", "#{pane_id}"]).trim().split("\n");
			expect(panesAfterStart).toHaveLength(2);
			rail.dispose();
			const panesAfterDispose = tmux(["list-panes", "-F", "#{pane_id}"]).trim().split("\n");
			expect(panesAfterDispose).toEqual([ownerPane]);
		} finally {
			try {
				tmux(["kill-server"]);
			} catch {
				// Already closed.
			}
			rmSync(tmuxTmpDir, { recursive: true, force: true });
		}
	});

	it("waits for initial resize after split, bounds timeout, and skips when inactive or already resized", async () => {
		const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		const origColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
		const setStdout = (key: "isTTY" | "columns", value: boolean | number) => {
			Object.defineProperty(process.stdout, key, { value, configurable: true, writable: true });
		};
		try {
			setStdout("isTTY", true);
			setStdout("columns", 160);
			const rail = new TmuxStatusRail(() => ["Session"], { pane: "%7", runTmux: () => "%8" });
			rails.push(rail);

			await rail.waitForInitialResize(50);

			expect(rail.start()).toBe(true);
			let resolvedOnEvent = false;
			const waitEvent = rail.waitForInitialResize(200).then(() => {
				resolvedOnEvent = true;
			});
			expect(resolvedOnEvent).toBe(false);
			setStdout("columns", 119);
			process.stdout.emit("resize");
			await waitEvent;
			expect(resolvedOnEvent).toBe(true);

			await rail.waitForInitialResize(50);

			setStdout("columns", 160);
			const listenersBefore = process.stdout.listenerCount("resize");
			await rail.waitForInitialResize(20);
			expect(process.stdout.listenerCount("resize")).toBe(listenersBefore);
		} finally {
			if (origIsTTY) Object.defineProperty(process.stdout, "isTTY", origIsTTY);
			if (origColumns) Object.defineProperty(process.stdout, "columns", origColumns);
		}
	});

	it("does not kill a live pane across a main-process stall, yet still stops on consecutive stale ticks", () => {
		vi.useFakeTimers();
		let perfNow = 1000;
		const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => perfNow);
		try {
			const runTmux = vi.fn(() => "%8");
			const closed = vi.fn();
			const rail = new TmuxStatusRail(() => ["Session"], { pane: "%7", runTmux, onClose: closed });
			rails.push(rail);
			expect(rail.start()).toBe(true);
			const framePath = rail.framePath!;
			const sizePath = join(dirname(framePath), "size.json");
			writeFileSync(sizePath, JSON.stringify({ columns: 40, rows: 32, at: Date.now() }));

			// Simulate a 7s event-loop stall where both wall clock and perf clock jump past the 6s heartbeat window.
			vi.setSystemTime(Date.now() + 7000);
			perfNow += 7000;
			vi.advanceTimersByTime(1000);
			expect(rail.active).toBe(true);
			expect(closed).not.toHaveBeenCalled();

			// Viewer catches up on the next normal 1s tick.
			writeFileSync(sizePath, JSON.stringify({ columns: 40, rows: 32, at: Date.now() }));
			perfNow += 1000;
			vi.advanceTimersByTime(1000);
			expect(rail.active).toBe(true);

			// Viewer truly stops while main process ticks normally every 1s -> stops after >6s.
			for (let i = 0; i < 7; i++) {
				perfNow += 1000;
				vi.advanceTimersByTime(1000);
			}
			expect(rail.active).toBe(false);
			expect(closed).toHaveBeenCalledOnce();
		} finally {
			perfSpy.mockRestore();
		}
	});
});
