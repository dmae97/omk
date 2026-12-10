import { tryAcquireLaneDispatch } from "./lane-dispatch-ownership.ts";
import { snapshotLaneDecision } from "./lane-input-snapshot.ts";
import type { CapabilityInventory } from "./loadouts.ts";
import { RESOURCE_ADMISSION_VERSION, type ResourceAdmissionDecision } from "./resource-admission.ts";
import { releaseWhenSettled, type SubagentLaneAuthority } from "./subagent-lane-contract.ts";
import { launchSubagentLanes } from "./subagent-lane-launcher.ts";
import { buildSubagentOrchestrationPlan } from "./subagent-orchestration.ts";

/**
 * Spec 020 Req1 — extension-facing subagent lane authority.
 *
 * A bound implementation is created by AgentSession and exposed to extension
 * tool contexts. It routes a caller's lane plan through the shared core
 * primitives (`buildSubagentOrchestrationPlan` → `launchSubagentLanes`) while
 * injecting the parent's admission decision, the shared `WorkloadPermitPool`,
 * and prompt-settlement child counters. Extensions must never raise parent
 * caps; `launchSubagentLanes` enforces the effective width as a floor of the
 * caller's configured cap and the parent's admission.
 */
export type {
	SubagentLaneAuthority,
	SubagentLaneAuthorityDispatchInput,
	SubagentLaneAuthorityDispatchResult,
} from "./subagent-lane-contract.ts";

/** Internal host binding the session supplies when constructing the authority. */
export interface SubagentLaneAuthorityHostBinding {
	readonly runId: string;
	readonly promptRunId?: string;
	/** Spawning session id, for the `lane-plan` run-log line only. */
	readonly sessionId?: string | null;
	readonly decision: ResourceAdmissionDecision | null;
	readonly permitPool: import("./workload-permit-pool.ts").WorkloadPermitPool;
	readonly inventory: CapabilityInventory;
	readonly signal?: AbortSignal;
	readonly getRemainingExecutionMs?: () => number | undefined;
	readonly spawnThreshold?: number;
	readonly noteDetachedChild: () => () => void;
}

/**
 * Bind a SubagentLaneAuthority to a session's admission decision, shared permit
 * pool, and prompt-settlement lifecycle. The returned authority's
 * dispatchLanes() enforces spec 020: the caller supplies lanes and a launcher;
 * the authority injects plan admission, the shared pool, and per-lane
 * settlement counters, and never lets the caller widen the parent's caps.
 */
/**
 * Unresolved child settlements keyed by the shared permit pool. AgentSession
 * recreates the authority per dispatch over the same pool, so per-instance
 * state alone would let a fresh instance forget an owned, unsettled child.
 */
const pendingSettlementsByPool = new WeakMap<object, Set<Promise<void>>>();

function unsettledSettlements(pool: object): Set<Promise<void>> {
	let set = pendingSettlementsByPool.get(pool);
	if (set === undefined) {
		set = new Set();
		pendingSettlementsByPool.set(pool, set);
	}
	return set;
}

export function createSubagentLaneAuthority(binding: SubagentLaneAuthorityHostBinding): SubagentLaneAuthority {
	const {
		runId,
		promptRunId,
		sessionId,
		decision: hostDecision,
		permitPool,
		inventory,
		signal,
		spawnThreshold,
		noteDetachedChild,
	} = binding;
	const decision = hostDecision === null ? null : snapshotLaneDecision(hostDecision);
	const pendingSettlements = unsettledSettlements(permitPool);
	return {
		permitPool,
		activePromptRunId: promptRunId,
		getCurrentResourceAdmission: () => decision,
		getRemainingExecutionMs: binding.getRemainingExecutionMs,
		noteDetachedChild,
		dispatchLanes: async (input) => {
			if (pendingSettlements.size > 0) {
				return {
					outcomes: [],
					effectiveLaneWidth: 0,
					maxObservedConcurrency: 0,
					blockers: ["ownership.unsettled"],
					warnings: [],
				};
			}
			const releaseDispatch = tryAcquireLaneDispatch(permitPool);
			if (!releaseDispatch) {
				return {
					outcomes: [],
					effectiveLaneWidth: 0,
					maxObservedConcurrency: 0,
					blockers: ["ownership.dispatch_active"],
					warnings: [],
				};
			}
			try {
				const launchLane = input.launchLane.bind(input);
				const plan = buildSubagentOrchestrationPlan({
					runId,
					lanes: input.lanes,
					inventory,
					spawnPlan: input.spawnPlan,
					spawnThreshold,
					maxParallelLanes: input.configuredMaxParallelLanes === 0 ? undefined : input.configuredMaxParallelLanes,
				});
				if (plan.blockers.length > 0) {
					return {
						outcomes: [],
						effectiveLaneWidth: 0,
						maxObservedConcurrency: 0,
						blockers: plan.blockers,
						warnings: plan.warnings,
					};
				}
				// §14.1: the caller's admission decision, if present, is authoritative.
				// Without one the launcher sees an unbounded parent (observe mode).
				const resolvedDecision =
					decision ??
					({
						schemaVersion: RESOURCE_ADMISSION_VERSION,
						decisionId: `admission-${runId}`,
						snapshotDigest: "none",
						pressure: "normal",
						action: "allow",
						maxToolConcurrency: Number.POSITIVE_INFINITY,
						maxParallelLanes: Number.POSITIVE_INFINITY,
						maxHeavyProcesses: Number.POSITIVE_INFINITY,
						reasons: [],
						decidedAt: new Date(0).toISOString(),
					} satisfies ResourceAdmissionDecision);

				const result = await launchSubagentLanes({
					plan,
					promptRunId: promptRunId ?? runId,
					sessionId,
					decision: resolvedDecision,
					permitPool,
					configuredMaxParallelLanes: input.configuredMaxParallelLanes,
					signal: signal && input.signal ? AbortSignal.any([signal, input.signal]) : (signal ?? input.signal),
					heavyLaneIds: input.heavyLaneIds,
					permitWaitTimeoutMs: input.permitWaitTimeoutMs,
					launchLane: async (context) => {
						// Spec 020 Req3.1/3.2 — child counter +1 immediately before the
						// admitted launch, -1 exactly once in terminal cleanup.
						const release = noteDetachedChild();
						let awaitingSettlement = false;
						try {
							const result = await launchLane(context);
							if (result?.status === "unsettled") {
								// Both owners must retain the same observation, not a caller-mutated field.
								const settlement = result.settlement;
								const reclaimSource = result.reclaim;
								// One reclaim call shared by both owners, so a proof is never requested twice.
								let reclaimOnce: Promise<{ readonly confirmedDead: boolean }> | undefined;
								const reclaim = reclaimSource
									? () => {
											reclaimOnce ??= reclaimSource();
											return reclaimOnce;
										}
									: undefined;
								awaitingSettlement = true;
								pendingSettlements.add(settlement);
								const idleReclaim = result.idleReclaim;
								releaseWhenSettled({ settlement, reclaim, idleReclaim }, () => {
									pendingSettlements.delete(settlement);
									release();
								});
								return { status: "unsettled", settlement, reclaim, idleReclaim };
							}
							return result;
						} finally {
							if (!awaitingSettlement) release();
						}
					},
				});
				return {
					outcomes: result.outcomes,
					effectiveLaneWidth: result.effectiveLaneWidth,
					maxObservedConcurrency: result.maxObservedConcurrency,
					blockers: plan.blockers,
					warnings: plan.warnings,
				};
			} finally {
				releaseDispatch();
			}
		},
	};
}
