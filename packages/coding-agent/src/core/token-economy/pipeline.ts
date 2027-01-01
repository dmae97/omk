/**
 * Unified paper-backed TokenEconomyEngine (variant: optimal-cut).
 */
import type { AgentMessage } from "omk-agent-core";
import { appendRunLog, RUN_LOG_DIR_ENV } from "../run-log.ts";
import { estimateMessageSliceTokens, selectOptimalPrefixCut } from "./cache-cost-gate.ts";
import { EpisodeFolder } from "./episode-folder.ts";
import { GoalAwareSkimmer } from "./goal-aware-skimmer.ts";
import { TrajectoryDietReducer } from "./trajectory-diet.ts";
import {
	CACHE_COST_GATE_ENV,
	EPISODE_FOLDING_ENV,
	GOAL_AWARE_SKIMMER_ENV,
	isTokenEconomyStageEnabled,
	TOKEN_ECONOMY_RUN_LOG,
	type TokenEconomyModelRef,
	type TokenEconomyStageStats,
	type TokenEconomyTelemetry,
	TRAJECTORY_DIET_ENV,
} from "./types.ts";

let lastTokenEconomyTelemetry: TokenEconomyTelemetry | undefined;
export function getLastTokenEconomyTelemetry(): TokenEconomyTelemetry | undefined {
	return lastTokenEconomyTelemetry;
}
export function resetLastTokenEconomyTelemetry(): void {
	lastTokenEconomyTelemetry = undefined;
}

function emptyStageStats(): TokenEconomyStageStats {
	return {
		dietAnsiLinesFolded: 0,
		dietRedundantElided: 0,
		dietResolvedErrorsCondensed: 0,
		skimmedCount: 0,
		skimmedSavedBytes: 0,
		foldedEpisodes: 0,
		foldedResults: 0,
		foldedSavedBytes: 0,
	};
}

export interface TokenEconomyProjectOptions {
	readonly model?: TokenEconomyModelRef;
	readonly protectedToolCallIds?: ReadonlySet<string>;
	readonly sessionId?: string | null;
	readonly expectedRemainingTurns?: number;
	readonly cacheExpired?: boolean;
	readonly env?: Readonly<Record<string, string | undefined>>;
}

export class TokenEconomyEngine {
	private readonly diet = new TrajectoryDietReducer();
	private readonly skimmer = new GoalAwareSkimmer();
	private readonly folder = new EpisodeFolder();
	private readonly committedPrefix = new WeakMap<AgentMessage, AgentMessage>();
	private projections = 0;
	private gateAllowed = 0;
	private gateDeferred = 0;
	private totalTokensSaved = 0;
	private lastGateReason: TokenEconomyTelemetry["lastGateReason"];
	private totals = emptyStageStats();

	snapshot(): TokenEconomyTelemetry {
		return {
			projections: this.projections,
			gateAllowed: this.gateAllowed,
			gateDeferred: this.gateDeferred,
			totalTokensSaved: this.totalTokensSaved,
			lastGateReason: this.lastGateReason,
			stageTotals: { ...this.totals },
		};
	}

	private applyCommitted(messages: AgentMessage[]): AgentMessage[] {
		let changed = false;
		const out = new Array<AgentMessage>(messages.length);
		for (let i = 0; i < messages.length; i++) {
			const prev = this.committedPrefix.get(messages[i]);
			if (prev && prev !== messages[i]) {
				out[i] = prev;
				changed = true;
			} else {
				out[i] = messages[i];
			}
		}
		return changed ? out : messages;
	}

	private commitRange(
		rawMessages: readonly AgentMessage[],
		chosenMessages: readonly AgentMessage[],
		startIndex: number,
	): number {
		const shared = Math.min(rawMessages.length, chosenMessages.length);
		let newlyCommitted = 0;
		for (let i = Math.max(0, startIndex); i < shared; i++) {
			if (chosenMessages[i] !== rawMessages[i]) {
				if (this.committedPrefix.get(rawMessages[i]) !== chosenMessages[i]) newlyCommitted += 1;
				this.committedPrefix.set(rawMessages[i], chosenMessages[i]);
			}
		}
		return newlyCommitted;
	}

	project(messages: AgentMessage[], options: TokenEconomyProjectOptions = {}): AgentMessage[] {
		const env = options.env ?? process.env;
		const useDiet = isTokenEconomyStageEnabled(env, TRAJECTORY_DIET_ENV);
		const useSkim = isTokenEconomyStageEnabled(env, GOAL_AWARE_SKIMMER_ENV);
		const useFold = isTokenEconomyStageEnabled(env, EPISODE_FOLDING_ENV);
		const useGate = isTokenEconomyStageEnabled(env, CACHE_COST_GATE_ENV);
		if (!useDiet && !useSkim && !useFold && !useGate) return messages;

		this.projections += 1;
		const baseline = this.applyCommitted(messages);

		let candidate = messages;
		let stage = emptyStageStats();
		if (useDiet) {
			const res = this.diet.reduce(candidate, { protectedToolCallIds: options.protectedToolCallIds });
			candidate = res.messages;
			stage = {
				...stage,
				dietAnsiLinesFolded: res.ansiLinesFolded,
				dietRedundantElided: res.redundantElided,
				dietResolvedErrorsCondensed: res.resolvedErrorsCondensed,
			};
		}
		if (useSkim) {
			const res = this.skimmer.skim(candidate, { protectedToolCallIds: options.protectedToolCallIds });
			candidate = res.messages;
			stage = { ...stage, skimmedCount: res.skimmedCount, skimmedSavedBytes: res.savedBytes };
		}
		if (useFold) {
			const res = this.folder.fold(candidate, { protectedToolCallIds: options.protectedToolCallIds });
			candidate = res.messages;
			stage = {
				...stage,
				foldedEpisodes: res.foldedEpisodes,
				foldedResults: res.foldedResults,
				foldedSavedBytes: res.savedBytes,
			};
		}

		// Preserve sticky cached projections for already-committed prefix entries if new stages did not touch them.
		if (candidate === messages) {
			lastTokenEconomyTelemetry = this.snapshot();
			return baseline;
		}

		if (useGate) {
			const contextWindow = options.model?.contextWindow;
			const pressurePercent =
				contextWindow && contextWindow > 0
					? (estimateMessageSliceTokens(baseline) / contextWindow) * 100
					: undefined;

			const cut = selectOptimalPrefixCut({
				originalMessages: baseline,
				projectedMessages: candidate,
				model: options.model,
				pressurePercent,
				expectedRemainingTurns: options.expectedRemainingTurns,
				cacheExpired: options.cacheExpired,
			});
			this.lastGateReason = cut.decision.reason;
			if (!cut.decision.allow || cut.cutIndex < 0) {
				this.gateDeferred += 1;
				lastTokenEconomyTelemetry = this.snapshot();
				this.logEvent(env, options.sessionId ?? null, false, cut.decision.reason, 0, stage);
				return baseline;
			}
			this.gateAllowed += 1;
			this.totalTokensSaved += cut.decision.tokensSaved;
			const committed = this.commitRange(messages, cut.messages, cut.cutIndex);
			if (committed > 0 && cut.cutIndex === 0) this.totals = stage;
			else if (committed > 0)
				this.totals = {
					dietAnsiLinesFolded: Math.max(this.totals.dietAnsiLinesFolded, stage.dietAnsiLinesFolded),
					dietRedundantElided: Math.max(this.totals.dietRedundantElided, stage.dietRedundantElided),
					dietResolvedErrorsCondensed: Math.max(
						this.totals.dietResolvedErrorsCondensed,
						stage.dietResolvedErrorsCondensed,
					),
					skimmedCount: Math.max(this.totals.skimmedCount, stage.skimmedCount),
					skimmedSavedBytes: Math.max(this.totals.skimmedSavedBytes, stage.skimmedSavedBytes),
					foldedEpisodes: Math.max(this.totals.foldedEpisodes, stage.foldedEpisodes),
					foldedResults: Math.max(this.totals.foldedResults, stage.foldedResults),
					foldedSavedBytes: Math.max(this.totals.foldedSavedBytes, stage.foldedSavedBytes),
				};
			lastTokenEconomyTelemetry = this.snapshot();
			this.logEvent(
				env,
				options.sessionId ?? null,
				true,
				cut.decision.reason,
				cut.decision.tokensSaved,
				this.totals,
			);
			return cut.messages;
		}

		const saved = Math.max(0, estimateMessageSliceTokens(baseline) - estimateMessageSliceTokens(candidate));
		this.totalTokensSaved += saved;
		if (this.commitRange(messages, candidate, 0) > 0) this.totals = stage;
		lastTokenEconomyTelemetry = this.snapshot();
		this.logEvent(env, options.sessionId ?? null, true, "no_change", saved, this.totals);
		return candidate;
	}

	private logEvent(
		env: Readonly<Record<string, string | undefined>>,
		sessionId: string | null,
		allowed: boolean,
		reason: string,
		tokensSaved: number,
		stage: TokenEconomyStageStats,
	): void {
		if (!env[RUN_LOG_DIR_ENV]?.trim()) return;
		try {
			appendRunLog(
				TOKEN_ECONOMY_RUN_LOG,
				{ event: "token_economy", sessionId, allowed, reason, tokensSaved, ...stage },
				{ env: env as NodeJS.ProcessEnv },
			);
		} catch {
			/* run-log failures must never affect provider requests */
		}
	}
}

const tokenEconomyByKey = new WeakMap<object, TokenEconomyEngine>();

export function applyTokenEconomyOutbound(
	key: object,
	messages: AgentMessage[],
	options: TokenEconomyProjectOptions = {},
): AgentMessage[] {
	let engine = tokenEconomyByKey.get(key);
	if (!engine) {
		engine = new TokenEconomyEngine();
		tokenEconomyByKey.set(key, engine);
	}
	return engine.project(messages, options);
}

/** Compact positional wrapper keeping `observation-masking.ts` within its line baseline. */
export function applyEconomy(
	key: object,
	messages: AgentMessage[],
	model: TokenEconomyModelRef | undefined,
	protectedToolCallIds: ReadonlySet<string> | undefined,
	session: { getSessionId(): string | null },
	env: Readonly<Record<string, string | undefined>>,
): AgentMessage[] {
	return applyTokenEconomyOutbound(key, messages, {
		model,
		protectedToolCallIds,
		sessionId: session.getSessionId(),
		env,
	});
}
