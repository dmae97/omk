import { Writable } from "node:stream";
import { execSync, spawn } from "child_process";
import { ProcessTerminal } from "omk-tui";
import { platform } from "os";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { copyToClipboard } from "../src/utils/clipboard.ts";

const mocks = vi.hoisted(() => {
	return {
		clipboard: {
			setText: vi.fn<(text: string) => Promise<void>>(),
		},
		execSync: vi.fn(),
		spawn: vi.fn(),
		platform: vi.fn<() => NodeJS.Platform>(),
		isWaylandSession: vi.fn<() => boolean>(),
	};
});

vi.mock("../src/utils/clipboard-native.js", () => {
	return {
		clipboard: mocks.clipboard,
	};
});

vi.mock("child_process", () => {
	return {
		execSync: mocks.execSync,
		spawn: mocks.spawn,
	};
});

vi.mock("os", () => {
	return {
		platform: mocks.platform,
	};
});

vi.mock("../src/utils/clipboard-image.js", () => {
	return {
		isWaylandSession: mocks.isWaylandSession,
	};
});

const mockedExecSync = vi.mocked(execSync);
const mockedSpawn = vi.mocked(spawn);
const mockedPlatform = vi.mocked(platform);

let originalWrite: typeof process.stdout.write;
let stdoutWrites: string[];
let nativeResolved = false;

function osc52Writes(): string[] {
	return stdoutWrites.filter((write) => write.startsWith("\x1b]52;c;"));
}

beforeEach(() => {
	vi.unstubAllEnvs();
	vi.stubEnv("SSH_CONNECTION", "");
	vi.stubEnv("SSH_CLIENT", "");
	vi.stubEnv("MOSH_CONNECTION", "");
	vi.stubEnv("WSL_DISTRO_NAME", "");
	vi.stubEnv("WSL_INTEROP", "");
	vi.stubEnv("OMK_WSL", "");
	stdoutWrites = [];
	nativeResolved = false;
	mocks.clipboard.setText.mockReset();
	mocks.execSync.mockReset();
	mocks.spawn.mockReset();
	mocks.platform.mockReset();
	mocks.isWaylandSession.mockReset();
	mockedPlatform.mockReturnValue("darwin");
	mocks.isWaylandSession.mockReturnValue(false);
	mocks.clipboard.setText.mockImplementation(async () => {
		await new Promise((resolve) => setTimeout(resolve, 1));
		nativeResolved = true;
	});
	originalWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((...args: Parameters<typeof process.stdout.write>) => {
		const [chunk] = args;
		if (typeof chunk === "string" && chunk.startsWith("\x1b]52;c;")) {
			stdoutWrites.push(chunk);
			return true;
		}
		return originalWrite(...args);
	}) as typeof process.stdout.write;
});

afterEach(() => {
	process.stdout.write = originalWrite;
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("copyToClipboard", () => {
	test("local native success skips OSC 52 and shell fallbacks", async () => {
		await copyToClipboard("hello");

		expect(mocks.clipboard.setText).toHaveBeenCalledWith("hello");
		expect(osc52Writes()).toHaveLength(0);
		expect(mockedExecSync).not.toHaveBeenCalled();
		expect(mockedSpawn).not.toHaveBeenCalled();
	});

	test.each([
		["OMK_CLIPBOARD_OSC52", "darwin"],
		["OMK_CLIPBOARD_OSC52", "win32"],
		["OMK_CLIPBOARD_OSC52", "linux"],
		["PI_CLIPBOARD_OSC52", "linux"],
	] as const)("%s=1 copies to remote terminal after successful %s copy", async (variable, platform) => {
		vi.stubEnv(variable, "1");
		mockedPlatform.mockReturnValue(platform);
		if (platform === "linux") vi.stubEnv("DISPLAY", ":99");
		await copyToClipboard("hello");
		expect(osc52Writes()).toEqual([`\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`]);
	});
	test("remote native success emits OSC 52 after native write", async () => {
		vi.stubEnv("SSH_CONNECTION", "client server");
		mocks.clipboard.setText.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 1));
			expect(osc52Writes()).toHaveLength(0);
			nativeResolved = true;
		});

		await copyToClipboard("hello");

		expect(nativeResolved).toBe(true);
		expect(osc52Writes()).toHaveLength(1);
		expect(mockedExecSync).not.toHaveBeenCalled();
	});

	test("OSC 52 goes through the running TUI's terminal output, so OMK_TUI_RESIZE_LOG counts it", async () => {
		vi.stubEnv("SSH_CONNECTION", "client server");
		const received: string[] = [];
		const terminal = new ProcessTerminal(
			new Writable({
				write(chunk, _encoding, callback) {
					received.push(String(chunk));
					callback();
				},
			}),
		);
		terminal.write("frame");
		try {
			await copyToClipboard("hello");
			const osc52 = `\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`;
			expect(received).toEqual(["frame", osc52]);
			expect(terminal.getOutputStats().submittedBytes).toBe(Buffer.byteLength(`frame${osc52}`));
			expect(osc52Writes()).toHaveLength(0);
		} finally {
			terminal.stop();
		}
	});

	test("local shell fallback success skips OSC 52", async () => {
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockReturnValue(Buffer.alloc(0));

		await copyToClipboard("hello");

		expect(mockedExecSync).toHaveBeenCalledWith("pbcopy", {
			input: "hello",
			stdio: ["pipe", "ignore", "ignore"],
			timeout: 5000,
		});
		expect(osc52Writes()).toHaveLength(0);
	});

	test("uses OSC 52 fallback when native and shell tools fail", async () => {
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockImplementation(() => {
			throw new Error("pbcopy failed");
		});

		await copyToClipboard("hello");

		expect(osc52Writes()).toHaveLength(1);
	});

	test("kills a stuck wl-copy process at the clipboard timeout", async () => {
		vi.useFakeTimers();
		mockedPlatform.mockReturnValue("linux");
		vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
		mocks.isWaylandSession.mockReturnValue(true);
		mockedExecSync.mockReturnValue(Buffer.alloc(0));

		const kill = vi.fn(() => true);
		const proc = {
			on: vi.fn(() => proc),
			stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
			kill,
		} as unknown as ReturnType<typeof spawn>;
		mockedSpawn.mockReturnValue(proc);

		const copying = copyToClipboard("hello");
		await vi.advanceTimersByTimeAsync(5000);
		await copying;

		expect(kill).toHaveBeenCalledWith("SIGKILL");
	});

	test("does not emit oversized OSC 52 payloads", async () => {
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockImplementation(() => {
			throw new Error("pbcopy failed");
		});

		await expect(copyToClipboard("x".repeat(80_000))).rejects.toThrow("Failed to copy to clipboard");
		expect(osc52Writes()).toHaveLength(0);
	});

	test("falls back to OSC 52 and PowerShell UTF-8 Set-Clipboard on WSL when Linux clipboard tools are missing", async () => {
		mockedPlatform.mockReturnValue("linux");
		vi.stubEnv("WSL_DISTRO_NAME", "Ubuntu-24.04");
		vi.stubEnv("WAYLAND_DISPLAY", "");
		vi.stubEnv("DISPLAY", "");

		const writes: string[] = [];
		const proc = {
			on: vi.fn((event: string, cb: (code?: number) => void) => {
				if (event === "close") queueMicrotask(() => cb(0));
				return proc;
			}),
			stdin: {
				on: vi.fn(),
				write: vi.fn((chunk: string) => {
					writes.push(chunk);
				}),
				end: vi.fn(),
			},
			kill: vi.fn(),
		} as unknown as ReturnType<typeof spawn>;
		mockedSpawn.mockReturnValue(proc);

		await copyToClipboard("안녕하세요 OMK");

		expect(osc52Writes()).toEqual([`\x1b]52;c;${Buffer.from("안녕하세요 OMK").toString("base64")}\x07`]);
		expect(mockedSpawn).toHaveBeenCalledWith(
			"powershell.exe",
			expect.arrayContaining(["-NoProfile", "-NonInteractive", "-Command"]),
			{ stdio: ["pipe", "ignore", "ignore"] },
		);
		expect(writes).toEqual(["안녕하세요 OMK"]);
	});

	test("skips blocking xclip/wl-copy probes on WSLg (OMK_WSL=1 + DISPLAY) and uses instant OSC 52 + async PowerShell", async () => {
		mockedPlatform.mockReturnValue("linux");
		vi.stubEnv("OMK_WSL", "1");
		vi.stubEnv("DISPLAY", ":0");
		vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
		mocks.isWaylandSession.mockReturnValue(true);

		const proc = {
			on: vi.fn((event: string, cb: (code?: number) => void) => {
				if (event === "close") queueMicrotask(() => cb(0));
				return proc;
			}),
			stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
			kill: vi.fn(),
		} as unknown as ReturnType<typeof spawn>;
		mockedSpawn.mockReturnValue(proc);

		await copyToClipboard("README.md");

		expect(mockedExecSync).not.toHaveBeenCalled();
		expect(osc52Writes()).toEqual([`\x1b]52;c;${Buffer.from("README.md").toString("base64")}\x07`]);
		expect(mockedSpawn).toHaveBeenCalledWith(
			"powershell.exe",
			expect.arrayContaining(["-NoProfile", "-NonInteractive", "-Command"]),
			{ stdio: ["pipe", "ignore", "ignore"] },
		);
	});
});
