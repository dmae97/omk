/**
 * Shared paste and character-input sanitization for Editor and Input.
 *
 * Handles tmux CSI-u (`\x1b[<cp>;5u`) and xterm modifyOtherKeys (`\x1b[27;5;<cp>~`)
 * re-encoded control characters inside bracketed paste, strips remaining ANSI/OSC/APC
 * terminal escape sequences cleanly without leaking parameter tails, and rejects C0,
 * DEL (0x7f), and 8-bit C1 (0x80-0x9f) control characters.
 */
import { extractAnsiCode } from "./ansi-codes.ts";

function decodeCtrlCodepoint(code: string, fallback: string): string {
	const cp = Number(code);
	if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
	if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
	return fallback;
}

/** Decode tmux CSI-u and modifyOtherKeys Ctrl+<letter> sequences embedded in paste payloads. */
export function decodeTmuxPasteControlSequences(text: string): string {
	return text
		.replace(/\x1b\[(\d+);5u/g, (match, code) => decodeCtrlCodepoint(code, match))
		.replace(/\x1b\[27;5;(\d+)~/g, (match, code) => decodeCtrlCodepoint(code, match));
}

/** Remove complete CSI/OSC/APC terminal escape sequences (and 8-bit CSI `\x9b...`) from text. */
export function stripTerminalEscapeSequences(text: string): string {
	if (!text.includes("\x1b") && !text.includes("\x9b")) return text;
	// Normalize 8-bit C1 CSI (`\x9b`) to 7-bit `\x1b[` so complete CSI tails are stripped cleanly too.
	const normalized = text.includes("\x9b") ? text.replace(/\x9b/g, "\x1b[") : text;
	let out = "";
	let i = 0;
	while (i < normalized.length) {
		if (normalized[i] === "\x1b") {
			const ansi = extractAnsiCode(normalized, i);
			if (ansi) {
				i += ansi.length;
				continue;
			}
		}
		out += normalized[i++];
	}
	return out;
}

/** True when `data` contains any C0 (< 0x20), DEL (0x7f), or 8-bit C1 (0x80-0x9f) control character. */
export function hasDisallowedControlChars(data: string): boolean {
	for (let i = 0; i < data.length; i++) {
		const code = data.charCodeAt(i);
		if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

/** Sanitize bracketed paste text for multi-line (`Editor`) or single-line (`Input`) insertion. */
export function sanitizePasteText(text: string, options: { readonly allowNewlines: boolean }): string {
	const decoded = decodeTmuxPasteControlSequences(text);
	const stripped = stripTerminalEscapeSequences(decoded);
	const normalized = options.allowNewlines
		? stripped.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ")
		: stripped.replace(/\r\n/g, "").replace(/\r/g, "").replace(/\n/g, "").replace(/\t/g, "    ");
	let filtered = "";
	for (let i = 0; i < normalized.length; i++) {
		const code = normalized.charCodeAt(i);
		if (options.allowNewlines && code === 0x0a) {
			filtered += "\n";
			continue;
		}
		if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
		filtered += normalized[i];
	}
	return filtered;
}
