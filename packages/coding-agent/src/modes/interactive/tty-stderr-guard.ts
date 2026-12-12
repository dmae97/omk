/**
 * Guards an interactive TTY's `process.stderr.write` while the TUI owns the screen.
 *
 * Background warnings, extension `console.error`/`console.warn` calls, and Node
 * runtime notices written directly to a shared TTY advance the terminal cursor
 * outside TUI's row tracking, scrolling pinned top-anchored chrome (such as the
 * left repository sidebar) off the top of the viewport. When stderr is a TTY
 * (and `OMK_TUI_RAW_STDERR !== "1"`), intercept and ring-buffer those writes
 * until the TUI releases the terminal (stop, suspend, external editor, crash).
 */

type StderrWrite = NodeJS.WriteStream["write"];

const DEFAULT_MAX_BUFFERED_ENTRIES = 64;

export class TtyStderrGuard {
	private readonly stream: Pick<NodeJS.WriteStream, "isTTY" | "write">;
	private readonly maxEntries: number;
	private originalWrite: StderrWrite | undefined;
	private readonly buffered: string[] = [];

	constructor(
		stream: Pick<NodeJS.WriteStream, "isTTY" | "write"> = process.stderr,
		maxEntries = DEFAULT_MAX_BUFFERED_ENTRIES,
	) {
		this.stream = stream;
		this.maxEntries = Math.max(1, Math.floor(maxEntries));
	}

	isInstalled(): boolean {
		return this.originalWrite !== undefined;
	}

	install(env: NodeJS.ProcessEnv = process.env): boolean {
		if (this.originalWrite !== undefined) return true;
		if (this.stream.isTTY !== true || env.OMK_TUI_RAW_STDERR === "1") return false;
		const original = this.stream.write.bind(this.stream) as StderrWrite;
		this.originalWrite = this.stream.write;
		const record = (text: string): void => {
			if (!text) return;
			this.buffered.push(text);
			if (this.buffered.length > this.maxEntries) {
				this.buffered.splice(0, this.buffered.length - this.maxEntries);
			}
		};
		this.stream.write = ((
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
			callback?: (err?: Error | null) => void,
		): boolean => {
			const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8";
			const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString(encoding);
			record(text);
			cb?.(null);
			return true;
		}) as StderrWrite;
		void original;
		return true;
	}

	uninstall(): void {
		if (this.originalWrite === undefined) return;
		this.stream.write = this.originalWrite;
		this.originalWrite = undefined;
	}

	getBufferedEntries(): readonly string[] {
		return [...this.buffered];
	}
}
