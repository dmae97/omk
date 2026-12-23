import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionFactory } from "../extensions/types.ts";
import { type MorphModelRef, resolveModelMorphFamily } from "../tool-morphing/index.ts";
import { isWorktreeRaceEnabled } from "../worktree-race.ts";
import {
	type EscalationRouteConfig,
	type EscalationStepDecision,
	isAutoEscalationEnabled,
	StallEscalationController,
} from "./escalation-controller.ts";

export const ESCALATION_MODEL_ENV = "OMK_ESCALATION_MODEL";
export const HARNESS_ESCALATION_EVENT = "omk:harness:escalation";

export interface AutoEscalationExtensionOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly route?: EscalationRouteConfig;
	readonly onWorktreeRace?: (decision: EscalationStepDecision) => void;
}

function parseModelSpec(raw: string | undefined, fallback: MorphModelRef): MorphModelRef {
	const trimmed = raw?.trim();
	if (!trimmed) return fallback;
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return { provider: fallback.provider, id: trimmed };
	return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
}

function shortHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

/** Extract stable hunk signatures across `edit`, `str_replace`, and V4A `apply_patch` payloads. */
export function extractHunksFromToolArgs(toolName: string, input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const record = input as Record<string, unknown>;
	if (toolName === "apply_patch" && typeof record.patch === "string") {
		const hunks: string[] = [];
		const fileMatches = record.patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm);
		for (const match of fileMatches) {
			const filePath = match[1]?.trim();
			if (filePath) hunks.push(`${filePath}:sig-${shortHash(record.patch)}`);
		}
		return hunks;
	}
	const path = typeof record.path === "string" ? record.path.trim() : undefined;
	if (!path) return [];
	if (typeof record.start_line === "number" && Number.isInteger(record.start_line)) {
		return [`${path}:${record.start_line}-${record.start_line}`];
	}
	if (typeof record.old_string === "string") {
		return [`${path}:sig-${shortHash(record.old_string.trim())}`];
	}
	if (Array.isArray(record.edits) && record.edits.length > 0) {
		return record.edits
			.map((item) =>
				item && typeof item === "object" && typeof (item as { oldText?: unknown }).oldText === "string"
					? `${path}:sig-${shortHash((item as { oldText: string }).oldText.trim())}`
					: undefined,
			)
			.filter((h): h is string => h !== undefined);
	}
	if (typeof record.patch === "string") {
		return [`${path}:sig-${shortHash(record.patch.trim())}`];
	}
	return [`${path}:whole`];
}

/**
 * Opt-in OMK harness extension (`OMK_AUTO_ESCALATION=1` or `OMK_PARETO_HARNESS=1`).
 * Registers zero handlers when disabled so G0 sessions stay byte-identical.
 */
export function createAutoEscalationExtension(options: AutoEscalationExtensionOptions = {}): ExtensionFactory {
	const env = options.env ?? process.env;
	return (omk: ExtensionAPI) => {
		if (!isAutoEscalationEnabled(env)) return;

		const defaultEscalation = parseModelSpec(env[ESCALATION_MODEL_ENV], {
			provider: "openai-codex",
			id: "gpt-5.3-codex",
		});
		let controller: StallEscalationController | undefined = options.route
			? new StallEscalationController(options.route)
			: undefined;

		let turnId = 0;
		let turnHunks: string[] = [];
		let turnParseError = false;
		let turnVerifyExitCode: number | null = null;
		let turnStderr = "";

		omk.on("tool_call", (event) => {
			if (event.toolName === "edit" || event.toolName === "str_replace" || event.toolName === "apply_patch") {
				turnHunks.push(...extractHunksFromToolArgs(event.toolName, event.input));
			}
			return undefined;
		});

		omk.on("tool_result", (event) => {
			const text = event.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			if (event.toolName === "bash") {
				turnVerifyExitCode = event.isError ? 1 : 0;
				turnStderr = event.isError ? text : "";
				return undefined;
			}
			if (!event.isError) return undefined;
			if (event.toolName === "edit" || event.toolName === "str_replace" || event.toolName === "apply_patch") {
				if (/(parse|syntax|invalid|not found|unclosed|ambiguous)/i.test(text)) {
					turnParseError = true;
				}
			}
			return undefined;
		});

		omk.on("turn_end", (_event, ctx) => {
			turnId += 1;
			const liveModel: MorphModelRef = ctx.model
				? { provider: ctx.model.provider, id: ctx.model.id }
				: { provider: "zai", id: "glm-5.3-flash" };
			const turn = {
				turnId,
				providerFamily: resolveModelMorphFamily(liveModel),
				touchedHunks: turnHunks,
				verifyExitCode: turnVerifyExitCode,
				normalizedStderrTopFrames: turnStderr,
				parseOrToolError: turnParseError,
			};
			turnHunks = [];
			turnParseError = false;
			turnVerifyExitCode = null;
			turnStderr = "";

			// A cancelled turn is no evidence, and anything queued now would start a new run.
			if (ctx.signal?.aborted) return;

			controller ??= new StallEscalationController({
				workerModel: liveModel,
				escalationModel: defaultEscalation,
			});
			const decision = controller.recordTurn(turn);

			if (
				decision.kind === "escalate" ||
				decision.kind === "deescalate" ||
				decision.kind === "spawn_worktree_race"
			) {
				omk.events.emit(HARNESS_ESCALATION_EVENT, decision);
				omk.appendEntry("harness_escalation", {
					kind: decision.kind,
					phase: decision.phase,
					reason: decision.diagnostics.reason,
					stallCount: decision.diagnostics.stallCount,
					editThrashIndex: decision.diagnostics.editThrashIndex,
				});
				if (decision.kind === "escalate" && typeof omk.sendUserMessage === "function") {
					omk.sendUserMessage(
						`Escalation triggered (${decision.diagnostics.reason}). Switch to ${decision.toModel.provider}/${decision.toModel.id} with compiled handoff:\n${decision.packet.packetText}`,
						{ deliverAs: "steer" },
					);
				}
				if (decision.kind === "spawn_worktree_race" && isWorktreeRaceEnabled(env)) {
					options.onWorktreeRace?.(decision);
				}
			}
		});
	};
}
