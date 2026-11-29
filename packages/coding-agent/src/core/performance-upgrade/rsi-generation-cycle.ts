/**
 * Single-generation closed-loop RSI cycle reusing the B12 anytime-valid promotion gate
 * and optional RRSI proposal/selection regularization (arXiv:2609.24972v3).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { evaluatePromotion, type PairedBlock, type PromotionPolicy, type PromotionReport } from "./promotion-gate.ts";
import {
	evaluateRrsiPreEval,
	evaluateRrsiSelection,
	type RrsiSelectionVerdict,
	type RsiRegularizationConfig,
	type RsiRegularizationReport,
} from "./rrsi-regularization.ts";

export const RSI_GENERATION_SCHEMA_VERSION = "omk.rsi.generation.v1" as const;

export const DEFAULT_FORBIDDEN_RSI_PREFIXES: readonly string[] = [
	"packages/coding-agent/src/guardrails/",
	"specs/constitution.md",
	".github/workflows/",
	".omk/",
];

export interface RsiPatchCandidate {
	readonly targetRelativePath: string;
	readonly nextContent: string;
	readonly summary: string;
	readonly hypothesisKey?: string;
	readonly components?: readonly string[];
	readonly editCount?: number;
}

export interface RsiPairedMeasurement {
	readonly semanticGate: boolean;
	readonly blocks: readonly PairedBlock[];
	readonly incumbentScore?: number;
	readonly candidateScore?: number;
	readonly incumbentPolicyTokens?: number;
	readonly candidatePolicyTokens?: number;
}

export interface RsiGenerationConfig {
	readonly generationId: string;
	readonly parentDigest: string | null;
	readonly workspaceRoot: string;
	readonly candidate: RsiPatchCandidate;
	readonly policy: PromotionPolicy;
	readonly measurePairedBlocks: (
		candidateWorkspaceRoot: string,
	) => Promise<RsiPairedMeasurement> | RsiPairedMeasurement;
	readonly forbiddenPathPrefixes?: readonly string[];
	readonly regularization?: RsiRegularizationConfig;
	readonly now?: () => string;
}

export type RsiGenerationOutcome =
	| "promoted"
	| "rolled_back"
	| "held"
	| "rejected_boundary"
	| "rejected_regularization";

export interface RsiGenerationReceipt {
	readonly schemaVersion: typeof RSI_GENERATION_SCHEMA_VERSION;
	readonly generationId: string;
	readonly parentDigest: string | null;
	readonly targetRelativePath: string;
	readonly baselineSha256: string;
	readonly candidateSha256: string;
	readonly finalSha256: string;
	readonly outcome: RsiGenerationOutcome;
	readonly reason: string;
	readonly semanticGate: boolean;
	readonly promotion: PromotionReport | null;
	readonly regularization?: RsiRegularizationReport;
	readonly completedAt: string;
	readonly receiptDigest: string;
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function sealReceipt(body: Omit<RsiGenerationReceipt, "receiptDigest">): RsiGenerationReceipt {
	return { ...body, receiptDigest: sha256Text(JSON.stringify(body)) };
}

function validateTargetPath(
	workspaceRoot: string,
	targetRelativePath: string,
	forbiddenPrefixes: readonly string[],
): { ok: true; normalizedRel: string; resolvedTarget: string } | { ok: false; reason: string } {
	if (!targetRelativePath.trim() || isAbsolute(targetRelativePath)) {
		return { ok: false, reason: "target path must be a non-empty relative path" };
	}
	const root = resolve(workspaceRoot);
	const resolvedTarget = resolve(root, targetRelativePath);
	const rel = relative(root, resolvedTarget).split("\\").join("/");
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		return { ok: false, reason: "target path escapes workspace root" };
	}
	const normalizedRel = normalize(rel).split("\\").join("/");
	for (const prefix of forbiddenPrefixes) {
		const cleanPrefix = prefix.replace(/^\/+/, "");
		if (normalizedRel === cleanPrefix || normalizedRel.startsWith(cleanPrefix)) {
			return { ok: false, reason: `target path crosses forbidden security/governance boundary: ${cleanPrefix}` };
		}
	}
	return { ok: true, normalizedRel, resolvedTarget };
}

export async function runRsiGenerationCycle(config: RsiGenerationConfig): Promise<RsiGenerationReceipt> {
	const now = config.now ?? (() => new Date().toISOString());
	const forbidden = config.forbiddenPathPrefixes ?? DEFAULT_FORBIDDEN_RSI_PREFIXES;
	const candidateSha256 = sha256Text(config.candidate.nextContent);
	const pathCheck = validateTargetPath(config.workspaceRoot, config.candidate.targetRelativePath, forbidden);
	if (!pathCheck.ok) {
		return sealReceipt({
			schemaVersion: RSI_GENERATION_SCHEMA_VERSION,
			generationId: config.generationId,
			parentDigest: config.parentDigest,
			targetRelativePath: config.candidate.targetRelativePath,
			baselineSha256: "",
			candidateSha256,
			finalSha256: "",
			outcome: "rejected_boundary",
			reason: pathCheck.reason,
			semanticGate: false,
			promotion: null,
			completedAt: now(),
		});
	}

	const baselineContent = existsSync(pathCheck.resolvedTarget) ? readFileSync(pathCheck.resolvedTarget, "utf8") : "";
	const baselineSha256 = sha256Text(baselineContent);

	let regReport: RsiRegularizationReport | undefined;
	if (config.regularization) {
		const pre = evaluateRrsiPreEval({
			reg: config.regularization,
			baselineContent,
			nextContent: config.candidate.nextContent,
			editCount: config.candidate.editCount,
			hypothesisKey: config.candidate.hypothesisKey,
			components: config.candidate.components,
		});
		regReport = pre.report;
		if (pre.rejectReason) {
			return sealReceipt({
				schemaVersion: RSI_GENERATION_SCHEMA_VERSION,
				generationId: config.generationId,
				parentDigest: config.parentDigest,
				targetRelativePath: pathCheck.normalizedRel,
				baselineSha256,
				candidateSha256,
				finalSha256: baselineSha256,
				outcome: "rejected_regularization",
				reason: pre.rejectReason,
				semanticGate: false,
				promotion: null,
				regularization: regReport,
				completedAt: now(),
			});
		}
	}

	const candidateRoot = mkdtempSync(join(tmpdir(), "omk-rsi-candidate-"));
	let measurement: RsiPairedMeasurement;
	try {
		const candidateTarget = join(candidateRoot, pathCheck.normalizedRel);
		mkdirSync(dirname(candidateTarget), { recursive: true });
		writeFileSync(candidateTarget, config.candidate.nextContent, "utf8");
		measurement = await config.measurePairedBlocks(candidateRoot);
	} finally {
		rmSync(candidateRoot, { recursive: true, force: true });
	}

	const promotion = evaluatePromotion(measurement.blocks, config.policy, measurement.semanticGate);
	let selectionVerdict: RrsiSelectionVerdict | null = null;
	if (config.regularization?.selection && regReport) {
		selectionVerdict = evaluateRrsiSelection({
			incumbentScore: measurement.incumbentScore ?? Number.NaN,
			candidateScore: measurement.candidateScore ?? Number.NaN,
			bestObservedScore: config.regularization.bestObservedScore ?? measurement.incumbentScore ?? Number.NaN,
			incumbentPolicyTokens: measurement.incumbentPolicyTokens ?? Number.NaN,
			candidatePolicyTokens: measurement.candidatePolicyTokens ?? Number.NaN,
			structuralNovelty: regReport.structuralNovelty,
			config: config.regularization.selection,
		});
		regReport = { ...regReport, selection: selectionVerdict };
	}

	let outcome: RsiGenerationOutcome;
	let reason: string;
	let finalSha256 = baselineSha256;

	if (
		measurement.semanticGate &&
		promotion.decision === "promote" &&
		(!selectionVerdict || selectionVerdict.admissible)
	) {
		mkdirSync(dirname(pathCheck.resolvedTarget), { recursive: true });
		const stagePath = `${pathCheck.resolvedTarget}.rsi.${process.pid}.tmp`;
		writeFileSync(stagePath, config.candidate.nextContent, "utf8");
		renameSync(stagePath, pathCheck.resolvedTarget);
		finalSha256 = candidateSha256;
		outcome = "promoted";
		reason = selectionVerdict
			? `B12+RRSI promote (${promotion.n} paired blocks, ${selectionVerdict.branch})`
			: `B12 promote (${promotion.n} paired blocks, semanticGate=true)`;
	} else if (
		!measurement.semanticGate ||
		promotion.decision === "harm" ||
		(selectionVerdict && !selectionVerdict.admissible)
	) {
		outcome = "rolled_back";
		reason = !measurement.semanticGate
			? "semanticGate failed; candidate rejected and baseline retained"
			: promotion.decision === "harm"
				? `B12 harm detected (${promotion.n} paired blocks); baseline retained`
				: `RRSI selection veto: ${selectionVerdict?.reason ?? "inadmissible"}`;
	} else {
		outcome = "held";
		reason = `B12 noDecision (${promotion.n} paired blocks); baseline retained`;
	}

	return sealReceipt({
		schemaVersion: RSI_GENERATION_SCHEMA_VERSION,
		generationId: config.generationId,
		parentDigest: config.parentDigest,
		targetRelativePath: pathCheck.normalizedRel,
		baselineSha256,
		candidateSha256,
		finalSha256,
		outcome,
		reason,
		semanticGate: measurement.semanticGate,
		promotion,
		...(regReport ? { regularization: regReport } : {}),
		completedAt: now(),
	});
}
