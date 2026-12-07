import assert from "node:assert";
import { describe, it } from "node:test";
import { extractAnsiCode } from "../src/ansi-codes.ts";
import { StdinBuffer } from "../src/stdin-buffer.ts";
import { truncateToWidth, visibleWidth } from "../src/utils.ts";

describe("StdinBuffer surrogate pair preservation", () => {
	it("emits supplementary-plane Unicode characters intact without splitting UTF-16 surrogates", () => {
		const buffer = new StdinBuffer({ timeout: 10 });
		const emitted: string[] = [];
		buffer.on("data", (seq) => emitted.push(seq));
		buffer.process("a🚀한🔥b");
		assert.deepStrictEqual(emitted, ["a", "🚀", "한", "🔥", "b"]);
		buffer.destroy();
	});

	it("deduplicates Kitty printable CSI-u followed by matching supplementary-plane raw character", () => {
		const buffer = new StdinBuffer({ timeout: 10 });
		const emitted: string[] = [];
		buffer.on("data", (seq) => emitted.push(seq));
		buffer.process("\x1b[128640u🚀");
		assert.deepStrictEqual(emitted, ["\x1b[128640u"]);
		buffer.destroy();
	});
});

describe("extractAnsiCode ECMA-48 CSI boundary handling", () => {
	it("stops at any valid ECMA-48 CSI final byte instead of swallowing following text", () => {
		assert.deepStrictEqual(extractAnsiCode("\x1b[2AHello", 0), { code: "\x1b[2A", length: 4 });
		assert.deepStrictEqual(extractAnsiCode("\x1b[?25lHello", 0), { code: "\x1b[?25l", length: 6 });
		assert.deepStrictEqual(extractAnsiCode("\x1b[?2026hMap", 0), { code: "\x1b[?2026h", length: 8 });
		assert.strictEqual(visibleWidth("\x1b[2AHello"), 5);
		assert.strictEqual(visibleWidth("\x1b[?25lHello"), 5);
		assert.strictEqual(truncateToWidth("\x1b[2AHello World", 5, ""), "\x1b[2AHello\x1b[0m");
	});

	it("returns null for unterminated CSI sequences without scanning past invalid bytes", () => {
		assert.strictEqual(extractAnsiCode("\x1b[31", 0), null);
		assert.strictEqual(extractAnsiCode("\x1b[31\x01hello m", 0), null);
	});
});
