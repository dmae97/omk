import { assertLaneCap, snapshotLaneLaunchInput } from "./lane-input-snapshot.ts";
import { type LaneOutcome, releaseWhenSettled } from "./subagent-lane-contract.ts";
import { allLanesCompleted, createLaneFailureScope, laneFailureScopeEnabled } from "./subagent-lane-failure-scope.ts";
import type { LaunchSubagentLanesInput } from "./subagent-lane-input.ts";
import { observeLanePlan } from "./subagent-lane-plan-observe.ts";
import { laneReadyFrontierEnabled, logReadyFrontier, runReadyFrontier } from "./subagent-lane-ready-frontier.ts";
import type { SubagentOrchestrationPlan } from "./subagent-orchestration.ts";
import { WorkloadPermitError } from "./workload-permit-pool.ts";

export type { LaneOutcome, LaunchSubagentLanesInput, SubagentLaneContext } from "./subagent-lane-input.ts";

/**
 * Subagent lane launch authority (OMK v0.97.x roadmap §14, M6/PR10).
 *
 * Turns `buildSubagentOrchestrationPlan()` output into enforced execution:
 * the §14.2 effective width is a hard cap on concurrently active children,
 * batches run in order (writer serialization / path conflicts are encoded in
 * the plan's batches, which supplies the `pathConflictFreeWidth` term), and
 * heavy lanes draw permits from the PARENT's shared pool (§14.1 — a child
 * never constructs its own pool here; it receives this launcher's budget).
 *
 * §14.3 guarantees: child failure releases its permit (leak 0), parent
 * abort aborts queued permit waits and never launches unstarted lanes, and
 * the child context carries the parent decision with a width the child
 * cannot raise (§14.4: no API exists to widen — the context is read-only).
 */

export interface EffectiveLaneWidthInput {
	readonly planWidth: number;
	readonly configuredMaxParallelLanes?: number;
	readonly admissionMaxParallelLanes: number;
	readonly availableHeavyPermits: number;
	/** Widest conflict-free batch; the plan's batching already serializes writers. */
	readonly pathConflictFreeWidth: number;
}

/** Zero authority defers execution; configured zero retains its legacy unlimited meaning. */
export function computeEffectiveLaneWidth(input: EffectiveLaneWidthInput): number {
	assertLaneCap(input.planWidth, "planWidth", false);
	assertLaneCap(input.admissionMaxParallelLanes, "admissionMaxParallelLanes");
	assertLaneCap(input.availableHeavyPermits, "availableHeavyPermits");
	assertLaneCap(input.pathConflictFreeWidth, "pathConflictFreeWidth", false);
	if (input.configuredMaxParallelLanes !== undefined)
		assertLaneCap(input.configuredMaxParallelLanes, "configuredMaxParallelLanes");
	const configured =
		input.configuredMaxParallelLanes !== undefined && input.configuredMaxParallelLanes > 0
			? input.configuredMaxParallelLanes
			: Number.POSITIVE_INFINITY;
	const width = Math.min(
		input.planWidth,
		configured,
		input.admissionMaxParallelLanes,
		input.availableHeavyPermits,
		input.pathConflictFreeWidth,
	);
	return Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
}

export interface LaunchSubagentLanesResult {
	readonly outcomes: readonly LaneOutcome[];
	readonly effectiveLaneWidth: number;
	readonly maxObservedConcurrency: number;
	/** True only when every lane completed (no false completion on partial progress). */
	readonly allLanesCompleted: boolean;
}

/**
 * Heavy admission gate for the effective lane width. Omitted `heavyLaneIds`
 * preserves the legacy contract: remaining pool capacity gates the whole width.
 * An explicitly declared set narrows the gate to heavy work only (spec F06): a
 * light-only declaration or a mixed plan must not let the heavy pool stall light
 * lanes; mixed plans defer heavy lanes individually at permit acquisition.
 */
function computeHeavyAdmissionGate(
	poolSnapshot: { readonly capacity: number; readonly activeWeight: number },
	heavyLaneIds: ReadonlySet<string> | undefined,
	plan: SubagentOrchestrationPlan,
	maxHeavyProcesses: number,
): number {
	if (heavyLaneIds === undefined) return Math.max(0, poolSnapshot.capacity - poolSnapshot.activeWeight);
	if (heavyLaneIds.size === 0) return Number.POSITIVE_INFINITY;
	const allHeavy = plan.batches.every((batch) => batch.laneIds.every((id) => heavyLaneIds.has(id)));
	if (!allHeavy) return Number.POSITIVE_INFINITY;
	return Math.min(Math.max(0, poolSnapshot.capacity - poolSnapshot.activeWeight), maxHeavyProcesses);
}

/**
 * Execute a plan's batches with the §14.2 width as launcher authority.
 * Never throws for lane failures; the caller reads per-lane outcomes.
 */
export async function launchSubagentLanes(request: LaunchSubagentLanesInput): Promise<LaunchSubagentLanesResult> {
	const input = observeLanePlan(snapshotLaneLaunchInput(request));
	const poolSnapshot = input.permitPool.snapshot();
	const heavyAdmission = computeHeavyAdmissionGate(
		poolSnapshot,
		input.heavyLaneIds,
		input.plan,
		input.decision.maxHeavyProcesses,
	);
	const effectiveLaneWidth = computeEffectiveLaneWidth({
		planWidth: input.plan.route.width,
		configuredMaxParallelLanes: input.configuredMaxParallelLanes,
		admissionMaxParallelLanes: input.decision.maxParallelLanes,
		availableHeavyPermits: heavyAdmission,
		pathConflictFreeWidth: input.plan.batches.reduce((width, batch) => Math.max(width, batch.laneIds.length), 0),
	});

	const outcomes: LaneOutcome[] = [];
	const sourceOrder = new Map<string, number>();
	for (const batch of input.plan.batches) for (const id of batch.laneIds) sourceOrder.set(id, sourceOrder.size);
	let hasUnsettled = false;
	let active = 0;
	let maxObservedConcurrency = 0;
	const failureScope = createLaneFailureScope(input.plan, laneFailureScopeEnabled());

	if (laneReadyFrontierEnabled() && effectiveLaneWidth > 0 && !input.signal?.aborted) {
		// Spec 106 DG2: dependency-driven ready queue instead of the batch barrier.
		const stats = await runReadyFrontier({
			plan: input.plan,
			width: effectiveLaneWidth,
			failureScope,
			signal: input.signal,
			outcomes,
			runLane: (laneId) =>
				runLane(input, laneId, effectiveLaneWidth, {
					blocked: () => hasUnsettled,
					markUnsettled: () => {
						hasUnsettled = true;
					},
					enter: () => {
						active += 1;
						maxObservedConcurrency = Math.max(maxObservedConcurrency, active);
					},
					exit: () => {
						active -= 1;
					},
				}),
			hasUnsettled: () => hasUnsettled,
		});
		logReadyFrontier(stats.notStartedDueToFailure, outcomes.length, laneFailureScopeEnabled(), true);
		return {
			outcomes: outcomes.sort((a, b) => sourceOrder.get(a.laneId)! - sourceOrder.get(b.laneId)!),
			effectiveLaneWidth,
			maxObservedConcurrency,
			allLanesCompleted: allLanesCompleted(outcomes),
		};
	}

	let failSkips = 0; // lanes C1 kept from starting (not abort/unsettled holds)
	for (const batch of input.plan.batches) {
		const prior = [...outcomes];
		const blocked = batch.laneIds.every((laneId) => failureScope.isBlocked(laneId, prior));
		if (input.signal?.aborted || effectiveLaneWidth === 0 || blocked) {
			if (!input.signal?.aborted && effectiveLaneWidth && !hasUnsettled) failSkips += batch.laneIds.length;
			for (const laneId of batch.laneIds) {
				outcomes.push({
					laneId,
					status: input.signal?.aborted
						? "skipped-abort"
						: effectiveLaneWidth === 0
							? "admission-deferred"
							: "blocked-dependency",
				});
			}
			continue;
		}
		// Batches execute sequentially (dependency + writer serialization);
		// inside one batch, the effective width bounds the running children.
		let cursor = 0;
		const runners: Promise<void>[] = [];
		const runNext = async (): Promise<void> => {
			while (cursor < batch.laneIds.length) {
				const laneId = batch.laneIds[cursor];
				cursor += 1;
				const failureBlocked = failureScope.isBlocked(laneId, prior);
				if (failureBlocked && !input.signal?.aborted && !hasUnsettled) failSkips += 1;
				if (input.signal?.aborted || hasUnsettled || failureBlocked) {
					outcomes.push({ laneId, status: input.signal?.aborted ? "skipped-abort" : "blocked-dependency" });
					continue;
				}
				outcomes.push(
					await runLane(input, laneId, effectiveLaneWidth, {
						blocked: () => hasUnsettled,
						markUnsettled: () => {
							hasUnsettled = true;
						},
						enter: () => {
							active += 1;
							maxObservedConcurrency = Math.max(maxObservedConcurrency, active);
						},
						exit: () => {
							active -= 1;
						},
					}),
				);
			}
		};
		const workers = Math.min(effectiveLaneWidth, batch.laneIds.length);
		for (let i = 0; i < workers; i++) {
			runners.push(runNext());
		}
		await Promise.all(runners);
	}
	// Spec 106 §2a: batch arm of the A/B covariate; written only with C1 on.
	if (laneFailureScopeEnabled()) logReadyFrontier(failSkips, outcomes.length, true, false);
	return {
		outcomes: outcomes.sort((a, b) => sourceOrder.get(a.laneId)! - sourceOrder.get(b.laneId)!),
		effectiveLaneWidth,
		maxObservedConcurrency,
		allLanesCompleted: allLanesCompleted(outcomes),
	};
}

async function runLane(
	input: LaunchSubagentLanesInput,
	laneId: string,
	effectiveLaneWidth: number,
	gauge: {
		readonly enter: () => void;
		readonly exit: () => void;
		readonly blocked: () => boolean;
		readonly markUnsettled: () => void;
	},
): Promise<LaneOutcome> {
	let releasePermit: (() => void) | undefined;
	let retained = false;
	if (input.heavyLaneIds?.has(laneId)) {
		if (
			input.decision.action === "defer-heavy" ||
			input.permitPool.snapshot().capacity === 0 ||
			input.permitPool.snapshot().activeWeight >= input.decision.maxHeavyProcesses
		) {
			return { laneId, status: "admission-deferred" };
		}
		try {
			const permit = await input.permitPool.acquire({
				requestId: `lane-${laneId}`,
				promptRunId: input.promptRunId,
				workloadClass: "heavy",
				weight: 1,
				signal: input.signal,
				timeoutMs: input.permitWaitTimeoutMs ?? 60_000,
			});
			releasePermit = () => permit.release();
		} catch (error) {
			const code = error instanceof WorkloadPermitError ? error.code : "unknown";
			return {
				laneId,
				status: code === "aborted" ? "skipped-abort" : "permit-rejected",
				diagnostic: `permit.${code}`,
			};
		}
	}
	if (input.signal?.aborted || gauge.blocked()) {
		releasePermit?.();
		return { laneId, status: input.signal?.aborted ? "skipped-abort" : "blocked-dependency" };
	}
	gauge.enter();
	try {
		const result = await input.launchLane(
			Object.freeze({
				laneId,
				promptRunId: input.promptRunId,
				signal: input.signal,
				decision: input.decision,
				effectiveLaneWidth,
			}),
		);
		if (result?.status === "unsettled") {
			retained = true;
			gauge.markUnsettled();
			// A rejected settlement alone cannot prove termination; only a confirmed reclaim releases.
			releaseWhenSettled(result, () => {
				gauge.exit();
				releasePermit?.();
			});
			return { laneId, status: "unsettled" };
		}
		return { laneId, status: input.signal?.aborted ? "cancelled" : (result?.status ?? "completed") };
	} catch {
		// Child error text is untrusted and may contain credentials.
		return {
			laneId,
			status: input.signal?.aborted ? "cancelled" : "failed",
			diagnostic: "lane.execution_failed",
		};
	} finally {
		if (!retained) {
			gauge.exit();
			releasePermit?.();
		}
	}
}
