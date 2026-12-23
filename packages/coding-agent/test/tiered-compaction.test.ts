import { readFileSync, statSync } from "node:fs";
import type { AgentMessage } from "omk-agent-core";
import { type AssistantMessage, getModel, type ToolResultMessage } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applySessionOutboundContext,
	ObservationMasker,
	type SessionBranchReader,
} from "../src/core/compaction/observation-masking.ts";
import { isTieredCompactionEnabled } from "../src/core/compaction/tiered-compaction-flag.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";

const ENV = { OMK_TIERED_COMPACTION: "1" };
const START = Date.parse("2026-12-23T00:00:00Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** Priced like the Claude models: cached reads at 0.1, writes at 1.25. */
const PLAIN = getModel("anthropic", "claude-opus-4-8");
const BINDS_THINKING = getModel("anthropic", "claude-opus-5-6");

const NO_COMPACTION: SessionBranchReader = { getBranch: () => [], getSessionId: () => "tiered-test" };

interface Step {
	readonly tool: string;
	readonly args: Record<string, unknown>;
	readonly text: string;
	readonly isError?: boolean;
	readonly details?: Record<string, unknown>;
}

function body(name: string, lines: number): string {
	return Array.from({ length: lines }, (_, line) => `${name} line ${line}: ${"x".repeat(40)}`).join("\n");
}

function assistant(id: string, step: Step, timestamp: number, thinking: boolean): AssistantMessage {
	return {
		role: "assistant",
		content: [
			...(thinking ? [{ type: "thinking" as const, thinking: "why", thinkingSignature: `signed-${id}` }] : []),
			{ type: "toolCall", id, name: step.tool, arguments: step.args },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-8",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp,
	};
}

/** One request per step: the history the model saw before it made that call, ten seconds apart. */
function requestsOf(steps: readonly Step[], options: { thinking?: boolean } = {}): AgentMessage[][] {
	const history: AgentMessage[] = [{ role: "user", content: "fix the parser", timestamp: START }];
	const requests = [[...history]];
	for (const [index, step] of steps.entries()) {
		const at = START + index * 10 * SECOND;
		history.push(assistant(`call-${index}`, step, at, options.thinking === true));
		history.push({
			role: "toolResult",
			toolCallId: `call-${index}`,
			toolName: step.tool,
			content: [{ type: "text", text: step.text }],
			details: step.details,
			isError: step.isError === true,
			timestamp: at + SECOND,
		});
		requests.push([...history]);
	}
	return requests;
}

function send(
	requests: readonly AgentMessage[][],
	options: {
		model?: typeof PLAIN | typeof BINDS_THINKING;
		session?: SessionBranchReader;
		env?: NodeJS.ProcessEnv;
	} = {},
): AgentMessage[][] {
	const masker = new ObservationMasker();
	return requests.map((messages, index) => {
		vi.setSystemTime(START + index * 10 * SECOND);
		return applySessionOutboundContext(
			masker,
			messages,
			options.session ?? NO_COMPACTION,
			options.model ?? PLAIN,
			options.env ?? ENV,
		);
	});
}

function textOf(message: AgentMessage | undefined): string {
	const [first] = (message as ToolResultMessage).content;
	return first?.type === "text" ? first.text : "";
}

function resultText(messages: readonly AgentMessage[], id: string): string {
	return textOf(messages.find((message) => message.role === "toolResult" && message.toolCallId === id));
}

/** What a prefix cache bills: unchanged leading messages at 0.1, the rest at 1.25. */
function bill(sent: readonly AgentMessage[][]): { cost: number; rewrites: number } {
	let cost = 0;
	let rewrites = 0;
	let previous: string[] = [];
	for (const messages of sent) {
		const wire = messages.map((message) => JSON.stringify(message));
		let shared = 0;
		while (shared < previous.length && previous[shared] === wire[shared]) shared += 1;
		if (shared < previous.length) rewrites += 1;
		for (const [index, message] of wire.entries()) cost += (message.length / 4) * (index < shared ? 0.1 : 1.25);
		previous = wire;
	}
	return { cost, rewrites };
}

/** Read, edit, test, read again: the loop most coding sessions are made of. */
function editLoop(rounds: number): Step[] {
	return Array.from({ length: rounds }, (_, round): Step[] => [
		{ tool: "read", args: { path: `src/part-${round % 3}.ts` }, text: body(`part-${round % 3} v${round}`, 60) },
		{ tool: "edit", args: { path: `src/part-${round % 3}.ts`, edits: [] }, text: "ok" },
		{ tool: "bash", args: { command: "npm test" }, text: body(`test run ${round}`, 30), isError: round % 2 === 0 },
	]).flat();
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(START);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("OMK_TIERED_COMPACTION on outbound requests", () => {
	it("is off unless the flag or the Pareto bundle asks for it", () => {
		expect(isTieredCompactionEnabled({})).toBe(false);
		expect(isTieredCompactionEnabled({ OMK_TIERED_COMPACTION: "1" })).toBe(true);
		expect(isTieredCompactionEnabled({ OMK_PARETO_HARNESS: "1" })).toBe(true);
		expect(isTieredCompactionEnabled({ OMK_PARETO_HARNESS: "1", OMK_TIERED_COMPACTION: "0" })).toBe(false);
	});

	it("sends every result in full before it may fold it", () => {
		const steps: Step[] = [
			{ tool: "read", args: { path: "src/big.ts" }, text: body("big", 200) },
			{ tool: "bash", args: { command: "npm test" }, text: body("failure", 200), isError: true },
			{ tool: "read", args: { path: "src/big.ts" }, text: body("big again", 200) },
		];
		const sent = send(requestsOf(steps));

		for (const [index, step] of steps.entries()) expect(resultText(sent[index + 1], `call-${index}`)).toBe(step.text);
		expect(resultText(sent[3], "call-0")).toBe(steps[0].text);
	});

	it("bills less than carrying everything on the usual edit loop", () => {
		const requests = requestsOf(editLoop(40));
		const carried = bill(requests);
		const folded = bill(send(requests));

		expect(carried.rewrites).toBe(0);
		expect(folded.cost).toBeLessThan(carried.cost * 0.75);
		// Each rewrite re-bills everything behind it, so they have to be rare.
		expect(folded.rewrites).toBeLessThanOrEqual(requests.length / 10);
	});

	it("never changes a placeholder it has sent", () => {
		const sent = send(requestsOf(editLoop(40)));
		const seen = new Map<string, string>();
		for (const messages of sent) {
			for (const message of messages) {
				if (message.role !== "toolResult" || !textOf(message).startsWith("[old tool output:")) continue;
				const wire = JSON.stringify(message);
				expect(seen.get(message.toolCallId) ?? wire).toBe(wire);
				seen.set(message.toolCallId, wire);
			}
		}
		expect(seen.size).toBeGreaterThan(10);
	});

	it("returns the caller's own array while there is nothing to fold", () => {
		const [, second] = requestsOf(editLoop(1));
		expect(applySessionOutboundContext(new ObservationMasker(), second, NO_COMPACTION, PLAIN, ENV)).toBe(second);
	});

	it("keeps failures and instruction files, whatever their age", () => {
		const steps: Step[] = [
			{ tool: "read", args: { path: "/skills/review/SKILL.md" }, text: body("rule", 100) },
			{ tool: "bash", args: { command: "cat AGENTS.md" }, text: body("project rule", 100) },
			{ tool: "bash", args: { command: "npm test" }, text: body("failure", 100), isError: true },
			{ tool: "read", args: { path: "src/old.ts" }, text: body("old", 100) },
			...editLoop(20),
		];
		const last = send(requestsOf(steps)).at(-1)!;

		for (const index of [0, 1, 2]) expect(resultText(last, `call-${index}`)).toBe(steps[index].text);
		expect(resultText(last, "call-3")).toMatch(/^\[old tool output: 100 lines, \d+ bytes omitted; re-run to see\]$/);
	});

	it("keeps results that the model cannot get back by repeating the call", () => {
		const steps: Step[] = [
			{ tool: "invoke_subagent", args: { task: "review" }, text: body("finding", 100) },
			{ tool: "edit", args: { path: "src/a.ts" }, text: body("+ added", 100) },
			...editLoop(20),
		];
		const last = send(requestsOf(steps)).at(-1)!;
		for (const index of [0, 1]) expect(resultText(last, `call-${index}`)).toBe(steps[index].text);
	});

	it("weighs Korean text as the token estimate does, a token a character", () => {
		const foldedAt = (text: string): number =>
			send(requestsOf([{ tool: "read", args: { path: "notes.md" }, text }, ...editLoop(20)]))
				.slice(1)
				.findIndex((messages) => resultText(messages, "call-0") !== text);

		expect(foldedAt("가".repeat(1_000))).toBeGreaterThan(0);
		expect(foldedAt("가".repeat(1_000))).toBe(foldedAt("x".repeat(4_000)));
	});

	it("names the log of a folded command that has one", () => {
		const log = "/tmp/omk-bash-0123456789abcdef.log";
		const steps: Step[] = [
			{ tool: "bash", args: { command: "npm run build" }, text: body("b", 100), details: { fullOutputPath: log } },
			...editLoop(20),
		];
		expect(resultText(send(requestsOf(steps)).at(-1)!, "call-0")).toContain(`full output: ${log}]`);
	});

	describe("on a model that binds thinking to its prefix", () => {
		it("changes nothing while the provider cache is warm", () => {
			const requests = requestsOf(editLoop(40), { thinking: true });
			const sent = send(requests, { model: BINDS_THINKING });
			expect(bill(sent).rewrites).toBe(0);
		});

		/** The state after `rounds` edit loops, asked for again `idle` later. */
		function resumeAfter(rounds: number, idle: number, env: NodeJS.ProcessEnv = ENV): boolean {
			const history = requestsOf(editLoop(rounds), { thinking: true }).at(-1)!;
			vi.setSystemTime(START + (rounds * 3 - 1) * 10 * SECOND + idle);
			return (
				applySessionOutboundContext(new ObservationMasker(), history, NO_COMPACTION, BINDS_THINKING, env) !==
				history
			);
		}

		it("folds once the cache has expired, and keeps that prefix afterwards", () => {
			const requests = requestsOf(editLoop(20), { thinking: true });
			const masker = new ObservationMasker();
			const history = requests.at(-1)!;
			const project = (now: number, messages: AgentMessage[]): AgentMessage[] => {
				vi.setSystemTime(now);
				return applySessionOutboundContext(masker, messages, NO_COMPACTION, BINDS_THINKING, ENV);
			};
			const lastRequest = START + 59 * 10 * SECOND;

			expect(project(lastRequest + 4 * MINUTE, history)).toBe(history);
			const afterBreak = project(lastRequest + 6 * MINUTE, history);
			expect(resultText(afterBreak, "call-0")).toContain("[old tool output:");

			const next: AgentMessage[] = [...history, { role: "user", content: "go on", timestamp: lastRequest }];
			expect(project(lastRequest + 6 * MINUTE, next).slice(0, history.length)).toEqual(afterBreak);
		});

		it("waits an hour when the cache was asked to live that long", () => {
			const env = { ...ENV, OMK_CACHE_RETENTION: "long" };
			expect(resumeAfter(20, 30 * MINUTE, env)).toBe(false);
			expect(resumeAfter(20, 61 * MINUTE, env)).toBe(true);
		});

		it("does not give up thinking for a small saving", () => {
			expect(resumeAfter(8, 6 * MINUTE)).toBe(false);
			expect(resumeAfter(20, 6 * MINUTE)).toBe(true);
		});
	});

	it("shows what a compaction kept in full until it has aged again", () => {
		const steps = editLoop(12);
		const requests = requestsOf(steps);
		const branch = (requestsSince: number): SessionBranchReader => ({
			getSessionId: () => "kept",
			getBranch: () => [
				{ type: "message", id: "kept", message: { role: "toolResult", toolCallId: "call-0" } },
				{ type: "compaction", id: "compaction", firstKeptEntryId: "kept" },
				...Array.from({ length: requestsSince }, (_, index) => ({
					type: "message",
					id: `after-${index}`,
					message: { role: "assistant" },
				})),
			],
		});
		const history = requests.at(-1)!;
		vi.setSystemTime(START + 60 * MINUTE);
		const masker = new ObservationMasker();
		const project = (requestsSince: number): AgentMessage[] =>
			applySessionOutboundContext(masker, history, branch(requestsSince), PLAIN, ENV);

		expect(resultText(project(40), "call-0")).toContain("[old tool output:");
		expect(resultText(project(2), "call-0")).toBe(steps[0].text);
		expect(resultText(project(40), "call-0")).toContain("[old tool output:");
	});
});

describe("OMK_TIERED_COMPACTION on bash output", () => {
	async function run(command: string): Promise<{ text: string; fullOutputPath?: string }> {
		vi.useRealTimers();
		vi.stubEnv("OMK_TIERED_COMPACTION", "1");
		// bash prints a warning line of its own when the caller's locale is not installed.
		vi.stubEnv("LC_ALL", "C");
		const result = await createBashToolDefinition(process.cwd()).execute(
			"call",
			{ command },
			undefined,
			undefined,
			undefined as never,
		);
		const [first] = result.content;
		return { text: first?.type === "text" ? first.text : "", fullOutputPath: result.details?.fullOutputPath };
	}

	it("says which lines it shows and keeps those lines whole", async () => {
		const line = (n: number): string => `step ${n}: ${"path/".repeat(20)}end-${n}`;
		const { text, fullOutputPath } = await run(
			`for i in $(seq 1 200); do printf 'step %s: ' "$i"; printf 'path/%.0s' $(seq 1 20); echo "end-$i"; done`,
		);

		const shown = /\[Showing lines 1-(\d+) and (\d+)-200 of 200 \(3\.0KB limit\)\. Full output: (\S+)\]/.exec(text);
		expect(shown, text.slice(-300)).not.toBeNull();
		const [, headEnd, tailStart, path] = shown!;
		const lines = text.split("\n");
		for (let n = 1; n <= Number(headEnd); n++) expect(lines).toContain(line(n));
		for (let n = Number(tailStart); n <= 200; n++) expect(lines).toContain(line(n));
		expect(lines).not.toContain(line(Number(headEnd) + 1));
		expect(lines).not.toContain(line(Number(tailStart) - 1));
		expect(Buffer.byteLength(text)).toBeLessThan(3_072 + 300);
		expect(path).toBe(fullOutputPath);
		// Command output can hold secrets.
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(readFileSync(path, "utf8").split("\n").slice(0, 200)).toEqual(
			Array.from({ length: 200 }, (_, index) => line(index + 1)),
		);
	});

	it("leaves output within the limit alone", async () => {
		const { text, fullOutputPath } = await run("seq 1 100");
		expect(text.trimEnd()).toBe(Array.from({ length: 100 }, (_, index) => String(index + 1)).join("\n"));
		expect(fullOutputPath).toBeUndefined();
	});
});
