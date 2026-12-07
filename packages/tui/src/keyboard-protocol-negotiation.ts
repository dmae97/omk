/**
 * Kitty keyboard protocol / Primary DA negotiation state machine for ProcessTerminal.
 *
 * Keeps the late-response window strictly bounded: Primary DA (`\x1b[?...c`) is the
 * in-order FIFO sentinel sent after `\x1b[?u`, so receiving DA closes late-response
 * interception immediately, and a silent fallback closes automatically after a short
 * unref'd grace timer so `Alt+[` never lags or risks mid-session protocol hijack.
 */

export const DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS = 7;
export const KITTY_KEYBOARD_PROTOCOL_FALLBACK_TIMEOUT_MS = 150;
export const KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS = 150;
export const KEYBOARD_PROTOCOL_LATE_WINDOW_MS = 500;
export const KITTY_KEYBOARD_PROTOCOL_QUERY = `\x1b[>${DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS}u\x1b[?u\x1b[c`;

export type KeyboardProtocolNegotiationSequence =
	| { type: "kitty-flags"; flags: number }
	| { type: "device-attributes" };

export function parseKeyboardProtocolNegotiationSequence(
	sequence: string,
): KeyboardProtocolNegotiationSequence | undefined {
	const kittyFlags = sequence.match(/^\x1b\[\?(\d+)u$/);
	if (kittyFlags) {
		return { type: "kitty-flags", flags: Number.parseInt(kittyFlags[1]!, 10) };
	}
	if (/^\x1b\[\?[\d;]*c$/.test(sequence)) {
		return { type: "device-attributes" };
	}
	return undefined;
}

function isNegotiationPrefix(sequence: string, allowBareEscapePrefix: boolean): boolean {
	return (allowBareEscapePrefix && sequence === "\x1b") || sequence === "\x1b[" || /^\x1b\[\?[\d;]*$/.test(sequence);
}

export interface KeyboardNegotiationHost {
	readonly write: (data: string) => void;
	readonly onKittyActive: (active: boolean) => void;
	readonly onFallback: () => void;
	readonly onForwardInput: (sequence: string) => void;
}

export class KeyboardProtocolNegotiator {
	private pushed = false;
	private kittyActive = false;
	private negotiationPending = false;
	private lateResponsePending = false;
	private buffer = "";
	private fallbackTimer?: ReturnType<typeof setTimeout>;
	private bufferFlushTimer?: ReturnType<typeof setTimeout>;
	private lateWindowTimer?: ReturnType<typeof setTimeout>;
	private readonly host: KeyboardNegotiationHost;

	constructor(host: KeyboardNegotiationHost) {
		this.host = host;
	}

	get isKittyActive(): boolean {
		return this.kittyActive;
	}

	start(): void {
		this.pushed = true;
		this.negotiationPending = true;
		this.lateResponsePending = false;
		this.clearBuffer();
		this.clearLateWindowTimer();
		this.host.write(KITTY_KEYBOARD_PROTOCOL_QUERY);
		this.fallbackTimer = setTimeout(() => {
			this.fallbackTimer = undefined;
			this.negotiationPending = false;
			this.lateResponsePending = true;
			if (this.buffer === "\x1b") {
				this.flushBufferAsInput();
			} else {
				this.scheduleBufferFlush();
			}
			this.scheduleLateWindowClose();
			this.host.onFallback();
		}, KITTY_KEYBOARD_PROTOCOL_FALLBACK_TIMEOUT_MS);
		this.fallbackTimer.unref?.();
	}

	/** Returns true when `sequence` was consumed or buffered as part of protocol negotiation. */
	consume(sequence: string): boolean {
		if (this.negotiationPending) {
			const parsed = this.readSequence(sequence, true);
			if (parsed === "pending") return true;
			if (this.handleParsed(parsed)) return true;
		}
		if (this.lateResponsePending) {
			const parsed = this.readSequence(sequence, false);
			if (parsed === "pending") {
				this.scheduleBufferFlush();
				return true;
			}
			if (this.handleParsed(parsed)) return true;
		}
		return false;
	}

	/** Tear down negotiation state; returns true if `\x1b[<u` should be written to pop Kitty mode. */
	disable(): boolean {
		const shouldPop = this.pushed || this.kittyActive || this.negotiationPending;
		this.pushed = false;
		this.kittyActive = false;
		this.negotiationPending = false;
		this.lateResponsePending = false;
		this.clearBuffer();
		this.clearFallbackTimer();
		this.clearLateWindowTimer();
		return shouldPop;
	}

	private handleParsed(parsed: KeyboardProtocolNegotiationSequence | undefined): boolean {
		if (!parsed) return false;
		if (parsed.type === "kitty-flags") {
			if (parsed.flags !== 0 && !this.kittyActive) {
				this.kittyActive = true;
				this.host.onKittyActive(true);
				this.negotiationPending = false;
				// Wait briefly only for the trailing Primary DA sentinel sent right after `\x1b[?u`.
				this.lateResponsePending = true;
				this.clearBuffer();
				this.clearFallbackTimer();
				this.scheduleLateWindowClose();
			}
			return true;
		}
		// Primary DA is the in-order FIFO sentinel after `\x1b[?u`: close late-response interception immediately.
		this.negotiationPending = false;
		this.lateResponsePending = false;
		this.clearBuffer();
		this.clearFallbackTimer();
		this.clearLateWindowTimer();
		if (!this.kittyActive) {
			this.host.onFallback();
		}
		return true;
	}

	private readSequence(
		sequence: string,
		allowBareEscapePrefix: boolean,
	): KeyboardProtocolNegotiationSequence | "pending" | undefined {
		if (this.buffer) {
			const combined = this.buffer + sequence;
			const parsed = parseKeyboardProtocolNegotiationSequence(combined);
			if (parsed) {
				this.clearBuffer();
				return parsed;
			}
			if (isNegotiationPrefix(combined, allowBareEscapePrefix)) {
				this.clearBufferFlushTimer();
				this.buffer = combined;
				return "pending";
			}
			this.flushBufferAsInput();
		}
		const parsed = parseKeyboardProtocolNegotiationSequence(sequence);
		if (parsed) return parsed;
		if (isNegotiationPrefix(sequence, allowBareEscapePrefix)) {
			this.clearBufferFlushTimer();
			this.buffer = sequence;
			return "pending";
		}
		return undefined;
	}

	private clearBuffer(): void {
		this.clearBufferFlushTimer();
		this.buffer = "";
	}

	private flushBufferAsInput(): void {
		if (!this.buffer) return;
		const sequence = this.buffer;
		this.clearBuffer();
		this.host.onForwardInput(sequence);
	}

	private scheduleBufferFlush(): void {
		if (!this.buffer || this.bufferFlushTimer) return;
		this.bufferFlushTimer = setTimeout(() => {
			this.bufferFlushTimer = undefined;
			this.flushBufferAsInput();
		}, KEYBOARD_PROTOCOL_RESPONSE_FRAGMENT_TIMEOUT_MS);
		this.bufferFlushTimer.unref?.();
	}

	private scheduleLateWindowClose(): void {
		this.clearLateWindowTimer();
		this.lateWindowTimer = setTimeout(() => {
			this.lateWindowTimer = undefined;
			this.lateResponsePending = false;
			this.flushBufferAsInput();
		}, KEYBOARD_PROTOCOL_LATE_WINDOW_MS);
		this.lateWindowTimer.unref?.();
	}

	private clearBufferFlushTimer(): void {
		if (!this.bufferFlushTimer) return;
		clearTimeout(this.bufferFlushTimer);
		this.bufferFlushTimer = undefined;
	}

	private clearFallbackTimer(): void {
		if (!this.fallbackTimer) return;
		clearTimeout(this.fallbackTimer);
		this.fallbackTimer = undefined;
	}

	private clearLateWindowTimer(): void {
		if (!this.lateWindowTimer) return;
		clearTimeout(this.lateWindowTimer);
		this.lateWindowTimer = undefined;
	}
}
