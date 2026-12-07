/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `omk` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports four modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *   - Graph: { graph: [{ id: "research", agent: "scout", task: "...", dependsOn: [] }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "omk-agent-core";
import type { Message } from "omk-ai";
import { StringEnum } from "omk-ai";
import { Container, Markdown, Spacer, Text } from "omk-tui";
import {
	admitWorkerSkills,
	createSubagentLoopGuard,
	type ExtensionAPI,
	getAgentDir,
	getMarkdownTheme,
	type SubagentLaneAuthority,
	type SubagentLoopGuard,
	withFileMutationQueue,
	workerProjectTrustEnv,
} from "open-multi-agent-kit";
import { Type } from "typebox";
import { type RunAttemptInput, runAdaptiveAgent } from "./adaptive-agent-runtime.ts";
import { deriveCapabilities } from "./agent-capability-router.ts";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import {
	type AgentCapabilities,
	buildCapabilitiesPreamble,
	buildCapabilityCatalog,
	type CapabilityCatalog,
	parseEmbeddedCapabilities,
	validateCapabilities,
	type WorkerSkillAdmit,
	workerSkillArgs,
} from "./capabilities.ts";
import {
	childExecutionBudgetMs,
	createExecutionBudget,
	type ExecutionBudget,
	exceedsParallelTaskLimit,
	remainingExecutionMs,
	resolveSubagentExecutionPolicy,
} from "./deadline-budget.ts";
import { DeadlineProfileStore } from "./deadline-profile-store.ts";
import {
	blockedResult,
	dependencyDigests,
	formatPartialResults,
	failedResult as isFailedResult,
	laneResult,
	truncateParallelOutput,
} from "./graph-result.ts";
import { inferSubagentLaneRole } from "./lane-role.ts";
import { runManagedProcess } from "./managed-process.ts";
import { canSpawnSubagents, childSubagentEnv } from "./nesting.ts";
import { runOwnedAgent } from "./owned-agent.ts";
import {
	emptyUsage,
	type SingleResult,
	type SubagentAttemptResult,
	toDetailsResult,
} from "./subagent-runtime-types.ts";
import { createSubagentStream } from "./subagent-stream.ts";
import { subagentWorkerEnv } from "./worker-env.ts";
import { createWorkerExtensionPlanner } from "./worker-extensions.ts";
import {
	type GraphTask,
	GraphValidationError,
	planTaskGraph,
	renderDependencyContext,
	type TaskGraphPlan,
} from "./workflow-graph.ts";

const COLLAPSED_ITEM_COUNT = 10;
const MAX_EXECUTION_BUDGET_MS = 840_000;
const EXECUTION_CLEANUP_RESERVE_MS = 15_000;
const DEFAULT_ATTEMPT_CUTOFF_MS = 600_000;
const MINIMUM_ATTEMPT_MS = 30_000;
const MAX_TASK_SHARDS = 3;
const MAX_TOKENS_PER_TASK_SHARD = 6_000;

// Capability catalog is expensive to build (scans every SKILL.md on disk); memoize
// once per dispatcher process.
let cachedCapabilityCatalog: CapabilityCatalog | null = null;
let cachedDeadlineProfileStore: DeadlineProfileStore | null = null;

function getCapabilityCatalog(): CapabilityCatalog {
	if (!cachedCapabilityCatalog) {
		cachedCapabilityCatalog = buildCapabilityCatalog({ agentDir: getAgentDir() });
	}
	return cachedCapabilityCatalog;
}

function getDeadlineProfileStore(): DeadlineProfileStore {
	if (!cachedDeadlineProfileStore) {
		cachedDeadlineProfileStore = new DeadlineProfileStore(
			path.join(getAgentDir(), "state", "subagent-deadline-profiles.json"),
		);
	}
	return cachedDeadlineProfileStore;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface ExecutionBudgetDetails {
	unbounded: boolean;
	hardDeadlineMs: number;
	elapsedMs: number;
	remainingMs: number;
	estimatedTokens: number;
	plannedShards: number;
	completedShards: number;
	resumeCount: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain" | "graph";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
	executionBudget: ExecutionBudgetDetails;
	graph?: { waves: readonly (readonly string[])[]; completedNodeIds: readonly string[] };
}

function summarizeExecutionBudget(
	budget: ExecutionBudget,
	results: readonly SingleResult[],
	unbounded: boolean,
): ExecutionBudgetDetails {
	return {
		unbounded,
		hardDeadlineMs: unbounded ? 0 : budget.hardDeadlineMs,
		elapsedMs: Date.now() - budget.startedAtMs,
		remainingMs: unbounded ? 0 : remainingExecutionMs(budget),
		estimatedTokens: results.reduce((sum, result) => sum + (result.deadline?.estimatedTokens ?? 0), 0),
		plannedShards: results.reduce((sum, result) => sum + (result.deadline?.plannedShardIds.length ?? 0), 0),
		completedShards: results.reduce((sum, result) => sum + (result.deadline?.completedShardIds.length ?? 0), 0),
		resumeCount: results.reduce((sum, result) => sum + (result.deadline?.resumeCount ?? 0), 0),
	};
}

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

function getResultOutput(result: SingleResult): string {
	const partialOutput = result.output || getFinalOutput(result.messages);
	if (isFailedResult(result)) {
		const diagnostic = result.errorMessage || result.stderr;
		if (diagnostic && partialOutput && !diagnostic.includes(partialOutput)) {
			return `${diagnostic}\n\nCheckpointed partial output:\n${partialOutput}`;
		}
		return diagnostic || partialOutput || "(no output)";
	}
	return partialOutput || "(no output)";
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = [];
	let nextIndex = 0;
	const runWorker = async (): Promise<void> => {
		while (nextIndex < items.length) {
			const current = nextIndex++;
			results[current] = await fn(items[current], current);
		}
	};
	const workers: Promise<void>[] = [];
	for (let worker = 0; worker < limit; worker++) workers.push(runWorker());
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omk-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getOmkInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "omk", args };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;
type ResultUpdateCallback = (partial: SingleResult) => void;
/** Worker extension argv for a worker `--model` (spec 057): `--no-extensions` plus forwarded `-e` paths. */
type WorkerExtensionArgsFn = (model: string | undefined) => string[];

/** Spec 106 SK6: the parent session's admission store for one subagent tool call, keyed by its args closure. */
const workerSkillAdmission = new WeakMap<WorkerExtensionArgsFn, WorkerSkillAdmit>();

/** Spawning session id for one subagent tool call, keyed by its args closure (no module-global state). */
const workerSpawningSession = new WeakMap<WorkerExtensionArgsFn, string | undefined>();
const workerParentRemainingMs = new WeakMap<WorkerExtensionArgsFn, () => number | undefined>();

/** Applies one lane's declared write scope to the actual worker process, preserving per-call ownership maps. */
function scopedWorkerArgs(
	base: WorkerExtensionArgsFn,
	writeScope: readonly string[] | undefined,
): WorkerExtensionArgsFn {
	if (!writeScope || writeScope.length === 0) return base;
	const scoped: WorkerExtensionArgsFn = (model) => [...base(model), "--write-scope", writeScope.join(",")];
	const admission = workerSkillAdmission.get(base);
	if (admission) workerSkillAdmission.set(scoped, admission);
	if (workerSpawningSession.has(base)) workerSpawningSession.set(scoped, workerSpawningSession.get(base));
	return scoped;
}

async function runSingleAgentAttempt(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	logicalTask: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	cutoffMs: number,
	signal: AbortSignal | undefined,
	onUpdate: ResultUpdateCallback | undefined,
	workerExtensionArgs: WorkerExtensionArgsFn,
	loopGuard: SubagentLoopGuard,
	spawningSessionId: string | undefined,
): Promise<SubagentAttemptResult> {
	const agent = agents.find((candidate) => candidate.name === agentName);
	if (!agent) throw new Error(`Unknown agent: ${agentName}`);

	// Spec 057 R1: workers skip user extensions unless OMK_WORKER_EXTENSIONS or the model's provider says otherwise.
	const args: string[] = ["--mode", "json", "-p", "--no-session", ...workerExtensionArgs(agent.model)];
	if (agent.model) args.push("--model", agent.model);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

	// Capability routing, three tiers: frontmatter is canonical; the embedded "Assigned
	// capabilities" body section is the fallback for the ~233 broad-catalog agents; the
	// deterministic capability router (name/description keyword classification against the
	// live catalog) is the final fallback for agents with neither (e.g. the ua-* pipeline
	// stages, or any new agent file dropped in without a capability declaration). Validate
	// against the live catalog so unknown (e.g. hallucinated) names are pruned and surfaced.
	const declaredCapabilities = agent.capabilities ?? parseEmbeddedCapabilities(agent.systemPrompt);
	let isAutoDerived = false;
	let effectiveCapabilities: AgentCapabilities | undefined = declaredCapabilities;
	if (!effectiveCapabilities) {
		const derived = deriveCapabilities(agent.name, agent.description, getCapabilityCatalog());
		if (derived.skills.length > 0) {
			effectiveCapabilities = derived;
			isAutoDerived = true;
		}
	}
	const validatedCapabilities = effectiveCapabilities
		? validateCapabilities(effectiveCapabilities, getCapabilityCatalog())
		: undefined;
	if (validatedCapabilities) {
		const unknowns = [
			...validatedCapabilities.unknownSkills,
			...validatedCapabilities.unknownMcp,
			...validatedCapabilities.unknownHooks,
		];
		if (unknowns.length > 0) {
			console.warn(`[subagent] agent "${agentName}" declares unknown capabilities: ${unknowns.join(", ")}`);
		}
	}
	// Spec 106 SK6 (OMK_SKILL_ADMISSION): see workerSkillArgs; flag off keeps the legacy args byte-identical.
	const skillArgs = workerSkillArgs(
		validatedCapabilities,
		getCapabilityCatalog,
		agent.enforceCapabilities === true,
		workerSkillAdmission.get(workerExtensionArgs),
	);
	args.push(...skillArgs.args);
	if (skillArgs.notices.length > 0) task = `${skillArgs.notices.join("\n")}\n\n${task}`;

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;

	const currentResult: SingleResult = {
		attemptId: randomUUID(),
		agent: agentName,
		agentSource: agent.source,
		task: logicalTask,
		exitCode: 0,
		messages: [],
		stderr: "",
		usage: emptyUsage(),
		model: agent.model,
		step,
	};

	const emitUpdate = () => {
		onUpdate?.({
			...currentResult,
			exitCode: -1,
			messages: [...currentResult.messages],
			usage: { ...currentResult.usage },
		});
	};

	try {
		let systemPromptForSpawn = agent.systemPrompt;
		if (validatedCapabilities) {
			const preamble = buildCapabilitiesPreamble(validatedCapabilities);
			if (preamble) {
				const prefixed = isAutoDerived
					? `${preamble}\n(auto-derived: no declared capabilities found; classified from agent name/description by the deterministic capability router, not curated)`
					: preamble;
				systemPromptForSpawn = `${prefixed}\n\n${agent.systemPrompt}`;
			}
		}
		if (systemPromptForSpawn.trim()) {
			const tmp = await writePromptToTempFile(agent.name, systemPromptForSpawn);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		args.push(`Task: ${task}`);
		const workerCwd = cwd ?? defaultCwd;
		const projectTrust = await workerProjectTrustEnv({ parentCwd: defaultCwd, workerCwd, signal });
		// Recheck the host budget at the final spawn boundary, after trust and capability work.
		cutoffMs = childExecutionBudgetMs(cutoffMs, workerParentRemainingMs.get(workerExtensionArgs)?.());
		if (cutoffMs <= 0) {
			currentResult.exitCode = 124;
			currentResult.stopReason = "deadline";
			currentResult.errorMessage =
				"Parent execution budget reserved for integration and verification; child not started";
			return {
				result: currentResult,
				process: {
					reason: "cutoff",
					elapsedMs: 0,
					cleanup: { termSent: false, killSent: false, processGroup: false },
					terminationObserved: true,
				},
			};
		}
		const stream = createSubagentStream(currentResult, onUpdate ? emitUpdate : undefined, signal, loopGuard);
		const invocation = getOmkInvocation(args);
		const processResult = await runManagedProcess({
			command: invocation.command,
			args: invocation.args,
			cwd: workerCwd,
			env: subagentWorkerEnv(childSubagentEnv(process.env), projectTrust, spawningSessionId),
			cutoffMs,
			signal,
			onStdout: stream.stdout,
			onStderr: stream.stderr,
		});
		currentResult.process = processResult;
		const streamFailure = stream.finish(processResult.reason === "completed" && processResult.exitCode === 0);
		currentResult.exitCode = processResult.exitCode;
		currentResult.output = getFinalOutput(currentResult.messages);
		if (processResult.reason === "cutoff") {
			currentResult.exitCode = 124;
			currentResult.stopReason = "deadline";
			currentResult.errorMessage = `Subagent attempt exceeded ${cutoffMs}ms cutoff`;
		} else if (processResult.reason === "aborted") {
			currentResult.exitCode = 130;
			currentResult.stopReason = "aborted";
			currentResult.errorMessage = "Subagent was aborted";
		} else if (processResult.reason === "spawn-error") {
			currentResult.exitCode = 1;
			currentResult.stopReason = "error";
			currentResult.errorMessage = processResult.errorMessage ?? "Unable to spawn subagent";
		}
		if (processResult.reason === "signal" || processResult.reason === "callback-error" || streamFailure) {
			currentResult.exitCode ||= 1;
			currentResult.stopReason = "error";
			currentResult.errorMessage =
				streamFailure ?? processResult.errorMessage ?? `Subagent terminated by ${processResult.signal}`;
		}
		if (!processResult.terminationObserved) {
			currentResult.exitCode ||= 1;
			currentResult.stopReason = "unsettled";
			currentResult.errorMessage = `${currentResult.errorMessage ?? "Subagent termination unconfirmed"} (unsettled)`;
		}
		return { result: currentResult, process: processResult };
	} finally {
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	unbounded: boolean,
	budget: ExecutionBudget,
	profileStore: DeadlineProfileStore,
	pendingSequentialTasks: number,
	workerExtensionArgs: WorkerExtensionArgsFn,
	laneAuthority?: SubagentLaneAuthority | null,
): Promise<SingleResult> {
	if (laneAuthority) {
		return runOwnedAgent(laneAuthority, {
			agent: agentName,
			task,
			step,
			signal,
			launch: (laneSignal) =>
				runSingleAgent(
					defaultCwd,
					agents,
					agentName,
					task,
					cwd,
					step,
					laneSignal,
					onUpdate,
					makeDetails,
					unbounded,
					budget,
					profileStore,
					pendingSequentialTasks,
					workerExtensionArgs,
				),
		});
	}
	const agent = agents.find((candidate) => candidate.name === agentName);
	if (!agent) {
		const available = agents.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: emptyUsage(),
			step,
		};
	}
	const reportUpdate: ResultUpdateCallback | undefined = onUpdate
		? (partial) =>
				onUpdate({
					content: [{ type: "text", text: partial.progress?.text || getResultOutput(partial) || "(running...)" }],
					details: makeDetails([partial]),
				})
		: undefined;
	// Spec 071: always on, one guard per logical task, so resumed attempts keep the usage already counted.
	const loopGuard = createSubagentLoopGuard();
	const spawningSessionId = workerSpawningSession.get(workerExtensionArgs);
	return await runAdaptiveAgent({
		agentName,
		agentSource: agent.source,
		logicalTask: task,
		model: agent.model,
		step,
		signal,
		budget,
		pendingSequentialTasks,
		profileStore,
		policy: {
			fallbackAttemptMs: DEFAULT_ATTEMPT_CUTOFF_MS,
			minimumAttemptMs: MINIMUM_ATTEMPT_MS,
			maxTokensPerShard: MAX_TOKENS_PER_TASK_SHARD,
		},
		onUpdate: reportUpdate,
		runAttempt: async (input: RunAttemptInput) =>
			await runSingleAgentAttempt(
				defaultCwd,
				agents,
				agentName,
				input.logicalTask,
				input.task,
				cwd,
				step,
				input.cutoffMs,
				signal,
				input.onUpdate,
				workerExtensionArgs,
				loopGuard,
				spawningSessionId,
			),
	});
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	writeScope: Type.Optional(
		Type.Array(Type.String(), {
			description: "Owned write paths for ownership-safe parallel scheduling (spec 020).",
		}),
	),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const GraphItem = Type.Object({
	id: Type.String({ description: "Unique task node id" }),
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task; use {dependencies} to inject declared dependency outputs" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Task node ids that must complete first" })),
	writeScope: Type.Optional(
		Type.Array(Type.String(), {
			description: "Owned write paths for ownership-safe parallel scheduling (spec 020).",
		}),
	),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	graph: Type.Optional(Type.Array(GraphItem, { description: "Validated dependency DAG executed in parallel waves" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	executionBudgetMs: Type.Optional(
		Type.Integer({
			description:
				"Internal wall-clock budget. Omit for the effort-specific finite default. The parent's remaining time reserves integration and verification capacity.",
			minimum: 60_000,
			maximum: MAX_EXECUTION_BUDGET_MS,
		}),
	),
	maxResumeAttempts: Type.Optional(
		Type.Integer({
			description: "Bounded retries for only the unfinished shard. Default: 1.",
			minimum: 0,
			maximum: 2,
			default: 1,
		}),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

export default function (omk: ExtensionAPI) {
	// A child at the nesting limit gets no subagent tool, so lanes cannot spawn lanes.
	if (!canSpawnSubagents(process.env)) return;
	const workerExtensions = createWorkerExtensionPlanner(omk);
	omk.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single, parallel, chain, or graph (validated dependency DAG with parallel waves and {dependencies} handoff).",
			"Effort sets bounded concurrency, task counts and deadlines, including Ultra. Delegate independent work early; leave time for integration and required verification. Long work is checkpointed and resumes only unfinished work within the budget.",
			'Default agent scope is "user" (from ~/.omk/agent/agents).',
			'To enable project-local agents in .omk/agents, set agentScope: "both" (or "project").',
		].join(" "),
		promptGuidelines: [
			"When using AdaptOrch, first call the actually exposed route_topology MCP tool, then dispatch the same graph IDs, task descriptions and dependencies (per-node depends_on or top-level from/to pairs, not both). Use only the observed routing result; never invent one.",
		],
		parameters: SubagentParams,
		resolveTimeoutMs: () => MAX_EXECUTION_BUDGET_MS + EXECUTION_CLEANUP_RESERVE_MS,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "user";
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const selectedModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const agents = discovery.agents.map((agent) =>
				agent.model || !selectedModel ? agent : { ...agent, model: selectedModel },
			);
			// The worker SDK clamps --thinking against its resolved model, including pinned models.
			const workerExtensionArgs: WorkerExtensionArgsFn = (model) => [
				...workerExtensions.argsFor(model, ctx.modelRegistry),
				...(ctx.thinkingLevel === undefined ? [] : ["--thinking", ctx.thinkingLevel]),
			];
			const parentLedger = {
				getEntries: () => ctx.sessionManager.getEntries(),
				appendCustomEntry: (customType: string, data?: unknown) => omk.appendEntry(customType, data),
			};
			workerSpawningSession.set(workerExtensionArgs, ctx.sessionManager?.getSessionId?.());
			workerSkillAdmission.set(workerExtensionArgs, (granted) => admitWorkerSkills(parentLedger, granted));
			const laneAuthority = ctx.getSubagentLaneAuthority?.();
			if (laneAuthority?.getRemainingExecutionMs)
				workerParentRemainingMs.set(workerExtensionArgs, laneAuthority.getRemainingExecutionMs);
			const confirmProjectAgents = params.confirmProjectAgents ?? true;
			const taskCount = params.tasks?.length || params.graph?.length || params.chain?.length || 1;
			const executionPolicy = resolveSubagentExecutionPolicy(
				ctx.thinkingLevel,
				taskCount,
				params.executionBudgetMs !== undefined,
			);
			const executionBudget = createExecutionBudget({
				hardDeadlineMs: childExecutionBudgetMs(
					params.executionBudgetMs ?? executionPolicy.defaultExecutionBudgetMs,
					laneAuthority?.getRemainingExecutionMs?.(),
				),
				cleanupReserveMs: EXECUTION_CLEANUP_RESERVE_MS,
				maxResumeAttempts: params.maxResumeAttempts ?? 1,
				maxTaskShards: MAX_TASK_SHARDS,
			});
			const profileStore = getDeadlineProfileStore();

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasGraph = (params.graph?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasGraph) + Number(hasSingle);

			let graphDetails: SubagentDetails["graph"];
			const makeDetails =
				(mode: SubagentDetails["mode"]) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results: results.map(toDetailsResult),
					executionBudget: summarizeExecutionBudget(executionBudget, results, executionPolicy.unbounded),
					...(mode === "graph" && graphDetails
						? { graph: { ...graphDetails, completedNodeIds: [...graphDetails.completedNodeIds] } }
						: {}),
				});

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			if (exceedsParallelTaskLimit(executionPolicy, taskCount)) {
				return {
					content: [
						{
							type: "text",
							text: `Too many subagent tasks (${taskCount}). Max is ${executionPolicy.maxParallelTasks} for this effort.`,
						},
					],
					details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "graph")([]),
					isError: true,
				};
			}

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				const requestedAgentNames = new Set<string>();
				if (params.chain) for (const step of params.chain) requestedAgentNames.add(step.agent);
				if (params.tasks) for (const t of params.tasks) requestedAgentNames.add(t.agent);
				if (params.graph) for (const node of params.graph) requestedAgentNames.add(node.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok)
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : hasGraph ? "graph" : "single")(
								[],
							),
						};
				}
			}

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdate({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						ctx.cwd,
						agents,
						step.agent,
						taskWithContext,
						step.cwd,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
						executionPolicy.unbounded,
						executionBudget,
						profileStore,
						params.chain.length - i,
						workerExtensionArgs,
						laneAuthority,
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}` }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getResultOutput(result);
				}
				return {
					content: [{ type: "text", text: getResultOutput(results[results.length - 1]) }],
					details: makeDetails("chain")(results),
				};
			}

			if (params.graph && params.graph.length > 0) {
				let plan: TaskGraphPlan;
				try {
					plan = planTaskGraph(params.graph as GraphTask[]);
				} catch (error) {
					const message = error instanceof GraphValidationError ? error.message : "Invalid task graph";
					return {
						content: [{ type: "text", text: message }],
						details: makeDetails("graph")([]),
						isError: true,
					};
				}
				if (exceedsParallelTaskLimit(executionPolicy, params.graph.length)) {
					return {
						content: [
							{
								type: "text",
								text: `Too many graph tasks (${params.graph.length}). Max is ${executionPolicy.maxParallelTasks}.`,
							},
						],
						details: makeDetails("graph")([]),
					};
				}

				const results: SingleResult[] = [];
				const outputs = new Map<string, string>();
				const resultById = new Map<string, SingleResult>();
				const completedNodeIds: string[] = [];
				graphDetails = { waves: plan.waves, completedNodeIds };

				// Spec 020 Req1 — when the session binds a lane authority, the DAG
				// routes through buildSubagentOrchestrationPlan → launchSubagentLanes.
				// Batches run sequentially, so renderDependencyContext sees completed
				// dependency outputs at launch time.
				if (laneAuthority) {
					const nodeById = new Map(plan.tasks);
					const lanes = params.graph.map((node) => ({
						id: node.id,
						role: inferSubagentLaneRole(node.agent, agents, node.writeScope),
						task: node.task,
						agentName: node.agent,
						dependsOn: node.dependsOn ?? [],
						...(node.writeScope ? { writeScope: node.writeScope } : {}),
					}));
					const dispatch = await laneAuthority.dispatchLanes({
						lanes,
						spawnPlan: {
							whyParallel: `${params.graph.length} DAG tasks in graph mode`,
							whyNotLocal: "isolated subagent context per node",
							independence: "explicit dependsOn DAG",
							expectedReceiptShape: "per-node SingleResult map",
							maxInlineTokens: 8192,
						},
						configuredMaxParallelLanes: executionPolicy.unbounded ? undefined : executionPolicy.concurrency,
						heavyLaneIds: laneAuthority.getCurrentResourceAdmission()
							? new Set(lanes.map((lane) => lane.id))
							: undefined,
						signal,
						launchLane: async ({ laneId, signal: laneSignal }) => {
							const task = nodeById.get(laneId);
							if (!task) return { status: "failed" as const };
							if ((task.dependsOn ?? []).some((id) => !outputs.has(id))) {
								resultById.set(laneId, blockedResult(task));
								return { status: "failed" as const };
							}
							const result = await runSingleAgent(
								ctx.cwd,
								agents,
								task.agent,
								renderDependencyContext(task, outputs),
								task.cwd,
								undefined,
								laneSignal,
								onUpdate,
								(results) => makeDetails("graph")(results.map((result) => ({ ...result, nodeId: laneId }))),
								executionPolicy.unbounded,
								executionBudget,
								profileStore,
								0,
								scopedWorkerArgs(
									workerExtensionArgs,
									params.graph?.find((node) => node.id === laneId)?.writeScope,
								),
							);
							result.nodeId = laneId;
							result.dependencyDigests = dependencyDigests(task, outputs);
							resultById.set(laneId, result);
							if (!isFailedResult(result)) {
								outputs.set(laneId, getResultOutput(result));
								completedNodeIds.push(laneId);
							}
							return laneResult(result);
						},
					});
					const outcomes = new Map(dispatch.outcomes.map((outcome) => [outcome.laneId, outcome]));
					for (const [id, task] of plan.tasks) {
						if (!resultById.has(id)) {
							const outcome = outcomes.get(id);
							resultById.set(
								id,
								blockedResult(
									task,
									dispatch.blockers.join("; ") ||
										outcome?.diagnostic ||
										outcome?.status ||
										"blocked-dependency",
								),
							);
						}
					}
					graphDetails = { waves: plan.waves, completedNodeIds: [...completedNodeIds] };
				} else {
					for (const [waveIndex, wave] of plan.waves.entries()) {
						const waveResults = await mapWithConcurrencyLimit<string, { id: string; result: SingleResult }>(
							[...wave],
							executionPolicy.concurrency,
							async (id) => {
								const task = plan.tasks.get(id);
								if (!task) throw new GraphValidationError(`node '${id}' disappeared after validation`);
								if ((task.dependsOn ?? []).some((dependency) => !outputs.has(dependency)))
									return { id, result: blockedResult(task) };
								const result = await runSingleAgent(
									ctx.cwd,
									agents,
									task.agent,
									renderDependencyContext(task, outputs),
									task.cwd,
									undefined,
									signal,
									onUpdate,
									(results) => makeDetails("graph")(results.map((result) => ({ ...result, nodeId: id }))),
									executionPolicy.unbounded,
									executionBudget,
									profileStore,
									plan.waves.length - waveIndex,
									workerExtensionArgs,
								);
								return { id, result };
							},
						);
						for (const { id, result } of waveResults) {
							result.nodeId = id;
							const task = plan.tasks.get(id);
							if (task) result.dependencyDigests = dependencyDigests(task, outputs);
							resultById.set(id, result);
							if (!isFailedResult(result)) {
								outputs.set(id, getResultOutput(result));
								completedNodeIds.push(id);
							}
						}
						graphDetails = { waves: plan.waves, completedNodeIds: [...completedNodeIds] };
						const failed = waveResults.filter(({ result }) => isFailedResult(result));
						if (failed.length > 0) break;
					}
				}
				for (const [id, task] of plan.tasks) results.push(resultById.get(id) ?? blockedResult(task));
				graphDetails = {
					waves: plan.waves,
					completedNodeIds: results
						.filter((result) => !isFailedResult(result))
						.flatMap((result) => (result.nodeId ? [result.nodeId] : [])),
				};
				const summaries = results.map((result) => {
					const status = isFailedResult(result) ? (result.stopReason ?? "failed") : "completed";
					return `### [${result.nodeId}] ${status}\n\n${truncateParallelOutput(getResultOutput(result))}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Graph: ${graphDetails.completedNodeIds.length}/${params.graph.length} completed in ${plan.waves.length} waves\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("graph")(results),
					isError: results.some(isFailedResult),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				if (exceedsParallelTaskLimit(executionPolicy, params.tasks.length))
					return {
						content: [
							{
								type: "text",
								text: `Too many parallel tasks (${params.tasks.length}). Max is ${executionPolicy.maxParallelTasks}.`,
							},
						],
						details: makeDetails("parallel")([]),
					};

				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: emptyUsage(),
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						onUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				// Spec 020 Req1 — when the session binds a lane authority, parallel
				// tasks route through buildSubagentOrchestrationPlan →
				// launchSubagentLanes (parent admission + shared pool + settlement).
				// Without one (bare/test contexts) keep the local concurrency path.
				let results: SingleResult[];
				if (laneAuthority) {
					const laneIndexById = new Map<string, number>();
					const lanes = params.tasks.map((t, index) => {
						const id = `task-${index}`;
						laneIndexById.set(id, index);
						return {
							id,
							role: inferSubagentLaneRole(t.agent, agents, t.writeScope),
							task: t.task,
							agentName: t.agent,
							...(t.writeScope ? { writeScope: t.writeScope } : {}),
						};
					});
					const dispatch = await laneAuthority.dispatchLanes({
						lanes,
						spawnPlan: {
							whyParallel: `${params.tasks.length} independent agent tasks requested in parallel mode`,
							whyNotLocal: "isolated subagent context per task",
							independence: "tasks declare no dependencies",
							expectedReceiptShape: "per-task SingleResult array",
							maxInlineTokens: 8192,
						},
						configuredMaxParallelLanes: executionPolicy.unbounded ? undefined : executionPolicy.concurrency,
						// Child omk processes are heavy — they draw the shared permit
						// only under a governed admission decision; observe/off keeps
						// the legacy breadth (spec Req1.3 vs. observe-mode semantics).
						heavyLaneIds: laneAuthority.getCurrentResourceAdmission()
							? new Set(lanes.map((lane) => lane.id))
							: undefined,
						signal,
						launchLane: async ({ laneId, signal: laneSignal }) => {
							const index = laneIndexById.get(laneId);
							if (index === undefined) return;
							const t = params.tasks?.[index];
							if (!t) return;
							const result = await runSingleAgent(
								ctx.cwd,
								agents,
								t.agent,
								t.task,
								t.cwd,
								undefined,
								laneSignal,
								(partial) => {
									if (partial.details?.results[0]) {
										allResults[index] = partial.details.results[0];
										emitParallelUpdate();
									}
								},
								makeDetails("parallel"),
								executionPolicy.unbounded,
								executionBudget,
								profileStore,
								1,
								scopedWorkerArgs(workerExtensionArgs, t.writeScope),
							);
							allResults[index] = result;
							emitParallelUpdate();
							return laneResult(result);
						},
					});
					if (dispatch.blockers.length > 0) {
						return {
							content: [{ type: "text", text: `Lane dispatch blocked: ${dispatch.blockers.join("; ")}` }],
							details: makeDetails("parallel")([]),
						};
					}
					// Req2.4 — lanes that never launched still yield a typed outcome,
					// never an empty-success. Convert non-launched outcomes to failed
					// results so the summary is honest.
					for (const outcome of dispatch.outcomes) {
						if (outcome.status === "completed") continue;
						const index = laneIndexById.get(outcome.laneId);
						if (index === undefined) continue;
						if (allResults[index].exitCode === -1) {
							allResults[index] = {
								agent: params.tasks[index].agent,
								agentSource: "unknown",
								task: params.tasks[index].task,
								exitCode: 1,
								messages: [],
								stderr: outcome.diagnostic ?? outcome.status,
								stopReason: outcome.status,
								usage: emptyUsage(),
							};
						}
					}
					results = allResults;
				} else {
					results = await mapWithConcurrencyLimit(params.tasks, executionPolicy.concurrency, async (t, index) => {
						const result = await runSingleAgent(
							ctx.cwd,
							agents,
							t.agent,
							t.task,
							t.cwd,
							undefined,
							signal,
							// Per-task update callback
							(partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = partial.details.results[0];
									emitParallelUpdate();
								}
							},
							makeDetails("parallel"),
							executionPolicy.unbounded,
							executionBudget,
							profileStore,
							1,
							workerExtensionArgs,
						);
						allResults[index] = result;
						emitParallelUpdate();
						return result;
					});
				}

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status = isFailedResult(r)
						? `failed${r.stopReason && r.stopReason !== "end" ? ` (${r.stopReason})` : ""}`
						: "completed";
					return `### [${r.agent}] ${status}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
					isError: results.some(isFailedResult),
				};
			}

			if (params.agent && params.task) {
				const result = await runSingleAgent(
					ctx.cwd,
					agents,
					params.agent,
					params.task,
					params.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					executionPolicy.unbounded,
					executionBudget,
					profileStore,
					1,
					workerExtensionArgs,
					laneAuthority,
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }],
						details: makeDetails("single")([result]),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: getResultOutput(result) }],
					details: makeDetails("single")([result]),
				};
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.graph && args.graph.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `graph (${args.graph.length} nodes)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const node of args.graph.slice(0, 3)) {
					const dependencies = node.dependsOn?.length ? ` ← ${node.dependsOn.join(",")}` : "";
					text += `\n  ${theme.fg("accent", node.id)}${theme.fg("dim", ` @${node.agent}${dependencies}`)}`;
				}
				if (args.graph.length > 3) text += `\n  ${theme.fg("muted", `... +${args.graph.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			if (isPartial) {
				return new Text(
					formatPartialResults(details.results, (name, args) => formatToolCall(name, args, theme.fg.bind(theme))),
					0,
					0,
				);
			}
			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = r.output || getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "graph") {
				const completed = details.graph?.completedNodeIds.length ?? 0;
				const total =
					details.graph?.waves.reduce((count, wave) => count + wave.length, 0) ?? details.results.length;
				const waves = details.graph?.waves.length ?? 0;
				const failed = details.results.some(isFailedResult);
				const icon = failed ? theme.fg("error", "✗") : theme.fg("success", "✓");
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("graph "))}${theme.fg("accent", `${completed}/${total} nodes · ${waves} waves`)}`;
				for (const result of details.results) {
					const id = result.nodeId ?? result.agent;
					const resultIcon = isFailedResult(result) ? theme.fg("error", "✗") : theme.fg("success", "✓");
					text += `\n${theme.fg("muted", "─── ")}${theme.fg("accent", id)} ${resultIcon}`;
					if (expanded) text += `\n${theme.fg("toolOutput", getResultOutput(result))}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = r.output || getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode !== -1 && !isFailedResult(r)).length;
				const failCount = details.results.filter((r) => r.exitCode !== -1 && isFailedResult(r)).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = isFailedResult(r) ? theme.fg("error", "✗") : theme.fg("success", "✓");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = r.output || getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: isFailedResult(r)
								? theme.fg("error", "✗")
								: theme.fg("success", "✓");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
}
