import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import {
	type CouplingGateDecision,
	evaluateParallelWriteCoupling,
	type FileDependencyNode,
	MAX_PARALLEL_WRITE_COUPLING,
} from "omk-adaptorch-wpl";
import { detectSourceLanguage } from "./goal-verify/ast-lexer.ts";
import { extractImportSpecifiers } from "./goal-verify/import-extractor.ts";
import type { SubagentOrchestrationPlan, SubagentScheduleBatch } from "./subagent-orchestration.ts";

export const COUPLING_GATE_ENV = "OMK_COUPLING_GATE";

export function isCouplingGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[COUPLING_GATE_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}

function resolveInternalDepSpecifier(fromFile: string, spec: string): string | undefined {
	if (spec.startsWith("node:")) return undefined;
	if (spec.startsWith(".")) return normalize(join(dirname(fromFile), spec)).replace(/\\/g, "/");
	if (spec.startsWith("crate::")) return spec;
	return undefined;
}

/** Build FileDependencyNode entries from workspace files for the AdaptOrch coupling gate. */
export function buildFileDependencyNodes(cwd: string, filePaths: readonly string[]): FileDependencyNode[] {
	const nodes: FileDependencyNode[] = [];
	const seen = new Set<string>();
	for (const raw of filePaths) {
		const rel = normalize(raw).replace(/\\/g, "/").replace(/^\.\//, "");
		if (!rel || seen.has(rel)) continue;
		seen.add(rel);
		const abs = join(cwd, rel);
		const language = detectSourceLanguage(rel);
		if (!language || !existsSync(abs)) {
			nodes.push({ path: rel, imports: [] });
			continue;
		}
		try {
			const source = readFileSync(abs, "utf8");
			const imports = extractImportSpecifiers(source, language)
				.map((spec) => resolveInternalDepSpecifier(rel, spec))
				.filter((dep): dep is string => dep !== undefined);
			nodes.push({ path: rel, imports });
		} catch {
			nodes.push({ path: rel, imports: [] });
		}
	}
	return nodes;
}

export interface PlanCouplingGateResult {
	readonly plan: SubagentOrchestrationPlan;
	readonly decision: CouplingGateDecision;
	readonly downgraded: boolean;
}

/**
 * Enforce AdaptOrch coupling-density gate (rho >= 0.25) on writer lanes of a subagent plan.
 * When coupled write targets exceed the threshold, parallel writer batches downgrade to
 * serialized single-lane batches (`width = 1`, `topology = "serial"`).
 */
export function applyCouplingGateToPlan(
	cwd: string,
	plan: SubagentOrchestrationPlan,
	options: { readonly maxCoupling?: number; readonly nodes?: readonly FileDependencyNode[] } = {},
): PlanCouplingGateResult {
	const writerLaneIds = new Set(
		plan.laneGrants.filter((grant) => grant.scheduler.writeSet.length > 0).map((grant) => grant.laneId),
	);
	const writePaths = plan.laneGrants.flatMap((grant) => grant.scheduler.writeSet.map((entry) => entry.path));
	const nodes = options.nodes ?? buildFileDependencyNodes(cwd, writePaths);
	const decision = evaluateParallelWriteCoupling({
		nodes,
		maxCoupling: options.maxCoupling ?? MAX_PARALLEL_WRITE_COUPLING,
	});

	if (decision.allowedParallelWrite || writerLaneIds.size <= 1) {
		return { plan, decision, downgraded: false };
	}

	const nextBatches: SubagentScheduleBatch[] = [];
	let downgraded = false;
	for (const batch of plan.batches) {
		const batchHasMultipleWriters = batch.laneIds.filter((id) => writerLaneIds.has(id)).length > 1;
		if (!batchHasMultipleWriters) {
			nextBatches.push({ ...batch, index: nextBatches.length });
			continue;
		}
		downgraded = true;
		for (const laneId of batch.laneIds) {
			nextBatches.push({
				index: nextBatches.length,
				laneIds: [laneId],
				reason: "serialized-writer",
			});
		}
	}

	if (!downgraded) return { plan, decision, downgraded: false };

	const nextWidth = nextBatches.reduce((max, b) => Math.max(max, b.laneIds.length), 0);
	const nextPlan: SubagentOrchestrationPlan = {
		...plan,
		batches: nextBatches,
		route: {
			...plan.route,
			width: nextWidth,
			criticalDepth: nextBatches.length,
			couplingDensity: decision.couplingDensity,
			topology: nextWidth <= 1 ? "serial" : plan.route.topology,
		},
		warnings: [...plan.warnings, `coupling_gate: ${decision.reason}`],
	};

	return { plan: nextPlan, decision, downgraded: true };
}
