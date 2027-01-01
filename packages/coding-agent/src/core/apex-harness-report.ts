/**
 * Report formatter for `/harness` (lazy-loaded on command execution so cold
 * startup stays free of subagent discovery, settings, and token-economy imports).
 */

import { getAgentDir } from "../config.ts";
import { getLastEffortV2Snapshot } from "./effort/effort-telemetry.ts";
import { describeActiveHarnessProfile, resolveEffectiveHarnessEnv } from "./harness-profile.ts";
import { getLastMemoryLeakSnapshot } from "./memory-leak-detector.ts";
import { SettingsManager } from "./settings-manager.ts";
import { discoverSubagentSpecs } from "./subagents/agent-discovery.ts";
import { formatSubagentDiscovery, searchSubagentSpecs } from "./subagents/catalog-search.ts";
import { BUILTIN_SUBAGENT_PRESETS } from "./subagents/presets.ts";
import { getLastTokenEconomyTelemetry } from "./token-economy/pipeline.ts";

function formatEconomy(): string {
	const t = getLastTokenEconomyTelemetry();
	if (!t) return "Token economy: no outbound projections recorded in this session yet.";
	const s = t.stageTotals;
	return [
		`Token economy: projections=${t.projections}, allowed=${t.gateAllowed}, deferred=${t.gateDeferred}, savedTokens=${t.totalTokensSaved}`,
		`Last gate reason: ${t.lastGateReason ?? "none"}`,
		`Stages: dietAnsi=${s.dietAnsiLinesFolded}, dietRedundant=${s.dietRedundantElided}, dietResolvedErr=${s.dietResolvedErrorsCondensed}, skimmed=${s.skimmedCount}(${s.skimmedSavedBytes}B), folded=${s.foldedEpisodes}ep/${s.foldedResults}res(${s.foldedSavedBytes}B)`,
	].join("\n");
}

function formatEffort(): string {
	const snap = getLastEffortV2Snapshot();
	if (!snap) return "EffortEngineV2: no classified tool-bearing calls recorded in this session yet.";
	const last = snap.lastDecision;
	const b = snap.bandCounts;
	const lines = [
		`EffortEngineV2: calls=${snap.calls}, switches=${snap.switches}, fastEscalations=${snap.fastEscalations}, clamped=${snap.clampedCalls}`,
		`Bands: scout=${b.scout}, standard=${b.standard}, deep=${b.deep}, peak=${b.peak}`,
	];
	if (last) {
		lines.push(
			`Last: level=${last.targetLevel ?? "unchanged"}, band=${last.targetBand}, difficulty=${last.difficultyScore}, surprise=${last.surpriseScore}, lambda=${last.shadowPriceLambda}`,
		);
	}
	return lines.join("\n");
}

function formatMemory(): string {
	const snap = getLastMemoryLeakSnapshot();
	const mem = process.memoryUsage();
	const heapMiB = (mem.heapUsed / (1024 * 1024)).toFixed(1);
	const rssMiB = (mem.rss / (1024 * 1024)).toFixed(1);
	if (!snap) {
		return `Memory/Leak: heap=${heapMiB}MiB rss=${rssMiB}MiB (no leak detector samples recorded yet)`;
	}
	const slopeKiB = (snap.slopeBytesPerSec / 1024).toFixed(1);
	const eta = snap.etaToLimitMs === null ? "n/a" : `${Math.round(snap.etaToLimitMs / 1000)}s`;
	return [
		`Memory/Leak: severity=${snap.severity} heap=${heapMiB}MiB rss=${rssMiB}MiB samples=${snap.sampleCount} troughs=${snap.troughCount}`,
		`Trend: slope=${slopeKiB}KiB/s mkZ=${snap.mannKendallZ} risingSteps=${snap.risingTroughSteps} handleSlope=${snap.handleSlopePerSample} ph=${snap.pageHinkleyScore}B eta=${eta} action=${snap.remediation}`,
	].join("\n");
}

function formatAgents(cwd: string, query: string, agentDir?: string): string {
	const discovered = discoverSubagentSpecs({ cwd, agentDir });
	const all = [...BUILTIN_SUBAGENT_PRESETS, ...discovered];
	const matches = searchSubagentSpecs(all, query, 12);
	return formatSubagentDiscovery(matches, all.length);
}

export function runApexHarnessCommand(
	rawArgs: string,
	cwd: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
	agentDir?: string,
): string {
	const trimmed = rawArgs.trim();
	const space = trimmed.indexOf(" ");
	const sub = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase() || "status";
	const rest = space < 0 ? "" : trimmed.slice(space + 1).trim();

	if (sub === "agents") return formatAgents(cwd, rest, agentDir);
	if (sub === "economy") return formatEconomy();
	if (sub === "effort") return formatEffort();
	if (sub === "memory") return formatMemory();
	if (sub === "status") {
		const summary = describeActiveHarnessProfile(env);
		const discoveredCount = discoverSubagentSpecs({ cwd, agentDir }).length + BUILTIN_SUBAGENT_PRESETS.length;
		return [
			`OMK harness profile: ${summary.profile} (${summary.activeFlags.length} active flags)`,
			`Flags: ${summary.activeFlags.length > 0 ? summary.activeFlags.join(", ") : "none (G0 defaults)"}`,
			`Subagent catalog: ${discoveredCount} available types (/harness agents <query>)`,
			formatEffort(),
			formatEconomy(),
			formatMemory().split("\n")[0]!,
		].join("\n");
	}
	return "Usage: /harness [status | agents [query] | economy | effort | memory]";
}

export function runApexHarnessCommandForSession(rawArgs: string, cwd: string, agentDir = getAgentDir()): string {
	const settings = SettingsManager.create(cwd, agentDir).getGlobalSettings() as {
		readonly harnessFlags?: Record<string, boolean | string | undefined>;
	};
	const env = resolveEffectiveHarnessEnv(settings, process.env);
	return runApexHarnessCommand(rawArgs, cwd, env, agentDir);
}
