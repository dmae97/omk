/**
 * Append-only log of environment facts, shared by every OMK process of this user.
 *
 * One line per event with O_APPEND, so concurrent sessions need no lock. There is no fsync: a lost
 * line costs one repeated failure, while a slow disk would stall the terminal.
 */

import { randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { foldPitfallEvents, type PitfallEntry, type PitfallEvent } from "./pitfall-ledger.ts";
import { isPitfallSubject, isToolName, isToolPitfall, PITFALL_REASONS } from "./tool-pitfall.ts";

const REWRITE_ABOVE_BYTES = 64 * 1024;
/** Only the newest part of a larger log is read. The rewrite then drops the rest. */
const MAX_READ_BYTES = 1024 * 1024;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const isPositive = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The file is local but its content reaches the system prompt, so every field is checked again. */
function parseEvent(line: string): PitfallEvent | undefined {
	let raw: Record<string, unknown> | null;
	try {
		raw = JSON.parse(line) as Record<string, unknown> | null;
	} catch {
		return undefined;
	}
	if (raw === null || typeof raw !== "object") return undefined;
	const { at, kind, tool, reason, subject, instead, count } = raw;
	if (!isPositive(at) || typeof tool !== "string" || typeof subject !== "string") return undefined;
	if (kind === "works") return isPitfallSubject(subject) ? { at, kind, tool, subject } : undefined;
	const known = PITFALL_REASONS.find((candidate) => candidate === reason);
	if (kind !== "failed" || !known || !isToolPitfall({ tool, reason: known, subject })) return undefined;
	if (count !== undefined && !isPositive(count)) return undefined;
	if (instead === undefined) return { at, kind, tool, reason: known, subject, count };
	if (typeof instead !== "string" || !isToolName(instead)) return undefined;
	return { at, kind, tool, reason: known, subject, count, instead };
}

export class PitfallStore {
	readonly path: string;

	constructor(agentDir: string) {
		this.path = join(agentDir, "harness2", "pitfalls.jsonl");
	}

	/** Best effort: a full or read-only disk must not disturb the run. */
	append(events: readonly PitfallEvent[]): void {
		if (events.length === 0) return;
		try {
			mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
			this.write(this.path, constants.O_APPEND, events);
		} catch {
			// The fact is learned again the next time the call fails.
		}
	}

	load(now: number): PitfallEntry[] {
		let text: string;
		let size: number;
		try {
			const fd = openSync(this.path, constants.O_RDONLY | NO_FOLLOW);
			try {
				const stat = fstatSync(fd);
				if (!stat.isFile()) return [];
				size = stat.size;
				const start = Math.max(0, size - MAX_READ_BYTES);
				const buffer = Buffer.alloc(size - start);
				text = buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, start));
			} finally {
				closeSync(fd);
			}
		} catch {
			return [];
		}
		const events = text.split("\n").flatMap((line) => parseEvent(line) ?? []);
		const entries = foldPitfallEvents(events, now);
		if (size > REWRITE_ABOVE_BYTES) this.rewrite(entries);
		return entries;
	}

	/** Replace the log by its current facts. An append that lands in between is lost, like any other lost line. */
	private rewrite(entries: readonly PitfallEntry[]): void {
		const temporary = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		try {
			this.write(
				temporary,
				constants.O_EXCL,
				entries.map(({ lastSeen, ...entry }) => ({ at: lastSeen, kind: "failed", ...entry })),
			);
			renameSync(temporary, this.path);
		} catch {
			try {
				unlinkSync(temporary);
			} catch {
				// Never created.
			}
		}
	}

	private write(path: string, flags: number, events: readonly PitfallEvent[]): void {
		const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | NO_FOLLOW | flags, 0o600);
		try {
			writeSync(fd, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
		} finally {
			closeSync(fd);
		}
	}
}
