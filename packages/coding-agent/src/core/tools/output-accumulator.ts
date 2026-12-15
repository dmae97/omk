import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerEvidenceArtifact, TOOL_OUTPUT_LOG_CONSUMERS } from "../evidence-lifecycle.ts";
import { HeadCapture, headTailTruncation } from "./output-head-tail.ts";
import { formatTier3StreamSummary, spillTier3BulkStdout } from "./tier3-obs-spill.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult, truncateTail } from "./truncate.ts";

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
	/**
	 * Spec 113: show head + marker + tail instead of tail only when a limit is passed
	 * (bash passes `OMK_EXEC_TRUNCATE_MIDDLE` default-on, `0`/`false`/`off` opts out).
	 */
	headTail?: boolean;
	/** TIER_3_BULK_STDOUT: fold >3 KB outputs to top 15 + bottom 25 lines and spill raw log to `<tmpdir>/omk-obs-<uid>/<sha256>.log`. */
	tier3BulkSpill?: boolean;
	tier3ObsDir?: string;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	fullOutputPath?: string;
	outputFilter?: { readonly name: "rtk"; readonly filter: "vitest" | "tsc"; readonly status: "applied" | "fallback" };
}

/** Full-output temp file: `<tmpdir>/<prefix>-<16 hex>.log` (bash uses prefix `omk-bash`; files are created 0600). */
export function defaultTempFilePath(prefix: string): string {
	const id = randomBytes(8).toString("hex");
	return join(tmpdir(), `${prefix}-${id}.log`);
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

/**
 * Incrementally tracks streaming output with bounded memory.
 *
 * Appends decode chunks with a streaming UTF-8 decoder, keeps only a decoded
 * tail for display snapshots, and opens a temp file when the full output needs
 * to be preserved.
 */
export class OutputAccumulator {
	private readonly maxLines: number;
	private readonly maxBytes: number;
	private readonly maxRollingBytes: number;
	private readonly tempFilePrefix: string;
	private readonly decoder = new TextDecoder();

	private rawChunks: Buffer[] = [];
	private tailText = "";
	private tailBytes = 0;
	private tailStartsAtLineBoundary = true;
	private totalRawBytes = 0;
	private totalDecodedBytes = 0;
	private completedLines = 0;
	private totalLines = 0;
	private currentLineBytes = 0;
	private hasOpenLine = false;
	private finished = false;

	private readonly head: HeadCapture | undefined;
	private readonly tier3BulkSpill: boolean;
	private readonly tier3ObsDir: string | undefined;

	private tempFilePath: string | undefined;
	private tempFileStream: WriteStream | undefined;

	constructor(options: OutputAccumulatorOptions = {}) {
		this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
		this.tempFilePrefix = options.tempFilePrefix ?? "omk-output";
		this.head = options.headTail === true ? new HeadCapture(this.maxBytes, this.maxLines) : undefined;
		this.tier3BulkSpill = options.tier3BulkSpill === true;
		this.tier3ObsDir = options.tier3ObsDir;
	}

	append(data: Buffer): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}

		this.totalRawBytes += data.length;
		this.appendDecodedText(this.decoder.decode(data, { stream: true }));

		if (this.tempFileStream || this.shouldUseTempFile()) {
			this.ensureTempFile();
			this.tempFileStream?.write(data);
		} else if (data.length > 0) {
			this.rawChunks.push(data);
		}
	}

	finish(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		this.appendDecodedText(this.decoder.decode());
		if (this.shouldUseTempFile()) {
			this.ensureTempFile();
		}
	}

	snapshot(options: { persistIfTruncated?: boolean; persist?: boolean } = {}): OutputSnapshot {
		const tailTruncation = truncateTail(this.getSnapshotText(), {
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		});
		const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
		const truncatedBy = truncated
			? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines"))
			: null;
		const truncation: TruncationResult = {
			...tailTruncation,
			truncated,
			truncatedBy,
			totalLines: this.totalLines,
			totalBytes: this.totalDecodedBytes,
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		};

		if (options.persist || (options.persistIfTruncated && truncation.truncated)) {
			this.ensureTempFile();
		}

		if (this.tier3BulkSpill && this.finished) {
			if (this.totalDecodedBytes === this.tailBytes) {
				const spilled = spillTier3BulkStdout(this.getSnapshotText(), { obsDir: this.tier3ObsDir });
				if (spilled.spilled) {
					return {
						content: spilled.content,
						truncation: { ...truncation, content: spilled.content, truncated: true },
						fullOutputPath: spilled.spillPath ?? this.tempFilePath,
					};
				}
			} else if (this.totalDecodedBytes > 0) {
				this.ensureTempFile();
				const summary = formatTier3StreamSummary({
					headText: this.head?.text || this.getSnapshotText(),
					tailText: this.getSnapshotText(),
					totalLines: this.totalLines,
					totalBytes: this.totalDecodedBytes,
					spillPath: this.tempFilePath,
				});
				return {
					content: summary,
					truncation: { ...truncation, content: summary, truncated: true },
					fullOutputPath: this.tempFilePath,
				};
			}
		}

		if (this.head && truncated) {
			const headTail = headTailTruncation(truncation, {
				headText: this.head.text,
				tailText: this.getSnapshotText(),
				fullOutputPath: this.tempFilePath,
			});
			return { content: headTail.content, truncation: headTail, fullOutputPath: this.tempFilePath };
		}

		return {
			content: truncation.content,
			truncation,
			fullOutputPath: this.tempFilePath,
		};
	}

	async closeTempFile(): Promise<void> {
		if (!this.tempFileStream) {
			return;
		}

		const stream = this.tempFileStream;
		this.tempFileStream = undefined;

		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				stream.off("finish", onFinish);
				reject(error);
			};
			const onFinish = () => {
				stream.off("error", onError);
				resolve();
			};
			stream.once("error", onError);
			stream.once("finish", onFinish);
			stream.end();
		});
		if (this.tempFilePath)
			registerEvidenceArtifact({
				producer: "tool-output-log",
				path: this.tempFilePath,
				requiredConsumers: TOOL_OUTPUT_LOG_CONSUMERS,
			});
	}

	getLastLineBytes(): number {
		return this.currentLineBytes;
	}

	private appendDecodedText(text: string): void {
		if (text.length === 0) {
			return;
		}

		const bytes = byteLength(text);
		this.head?.append(text, bytes);
		this.totalDecodedBytes += bytes;
		this.tailText += text;
		this.tailBytes += bytes;
		if (this.tailBytes > this.maxRollingBytes * 2) {
			this.trimTail();
		}

		let newlines = 0;
		let lastNewline = -1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			newlines++;
			lastNewline = i;
		}
		if (newlines === 0) {
			this.currentLineBytes += bytes;
			this.hasOpenLine = true;
		} else {
			this.completedLines += newlines;
			const tail = text.slice(lastNewline + 1);
			this.currentLineBytes = byteLength(tail);
			this.hasOpenLine = tail.length > 0;
		}
		this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
	}

	private trimTail(): void {
		const buffer = Buffer.from(this.tailText, "utf-8");
		if (buffer.length <= this.maxRollingBytes) {
			this.tailBytes = buffer.length;
			return;
		}

		let start = buffer.length - this.maxRollingBytes;
		while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
			start++;
		}

		this.tailStartsAtLineBoundary = start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
		this.tailText = buffer.subarray(start).toString("utf-8");
		this.tailBytes = byteLength(this.tailText);
	}

	private getSnapshotText(): string {
		if (this.tailStartsAtLineBoundary) {
			return this.tailText;
		}

		const firstNewline = this.tailText.indexOf("\n");
		return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1);
	}

	private shouldUseTempFile(): boolean {
		return (
			this.totalRawBytes > this.maxBytes || this.totalDecodedBytes > this.maxBytes || this.totalLines > this.maxLines
		);
	}

	private ensureTempFile(): void {
		if (this.tempFilePath) {
			return;
		}
		this.tempFilePath = defaultTempFilePath(this.tempFilePrefix);
		// Owner-only permissions: full output can contain secrets (env vars, tokens, etc.).
		this.tempFileStream = createWriteStream(this.tempFilePath, { mode: 0o600 });
		for (const chunk of this.rawChunks) {
			this.tempFileStream.write(chunk);
		}
		this.rawChunks = [];
	}
}
