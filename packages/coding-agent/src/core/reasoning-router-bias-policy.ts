/**
 * Policy content identity and approval binding for learned router bias snapshots (N21).
 *
 * `sourceRecordDigest` on `RouterBiasSnapshot` identifies the input ledger records,
 * NOT the applied policy payload. Before automatic promotion or apply, the host
 * recomputes `computeRouterBiasPolicyHash(snapshot)` over the actual bias cells
 * and verifies that the approval binds this exact policy hash, parent policy,
 * deployment scope, spec version, evaluator version, and optional formal
 * verification digest. Any mismatch fails closed and returns the parent policy.
 */

import { createHash } from "node:crypto";
import { isRouterBiasSnapshot, parseRouterBiasSnapshot, type RouterBiasSnapshot } from "./reasoning-router-bias.ts";

export const ROUTER_BIAS_APPROVAL_SCHEMA_VERSION = "router-bias-approval/v1" as const;
export const BASELINE_ROUTER_POLICY_HASH = "baseline:router-v4" as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PARENT_HASH_PATTERN = /^(?:baseline:[a-z0-9._-]+|[0-9a-f]{64})$/;
const VERSION_TOKEN = /^[a-zA-Z0-9._:/-]{1,128}$/;

export interface RouterBiasPolicyApproval {
	readonly schemaVersion: typeof ROUTER_BIAS_APPROVAL_SCHEMA_VERSION;
	/** Host-computed SHA-256 of the exact candidate policy payload. */
	readonly policyContentHash: string;
	/** Hash of the active parent policy this candidate transitions from. */
	readonly parentPolicyHash: string;
	/** Bound repository or deployment scope identifier. */
	readonly scope: string;
	/** Specification version checked against this candidate. */
	readonly specVersion: string;
	/** Evaluator version that produced the candidate's promotion verdict. */
	readonly evaluatorVersion: string;
	/** SHA-256 digest of the approval/promotion/verification evidence bundle. */
	readonly approvalEvidenceDigest: string;
	/** Optional SHA-256 digest of the N23 bounded formal verification verdict. */
	readonly verificationDigest?: string;
	/** Explicit approval flag for this bound policy identity. */
	readonly approved: boolean;
}

export interface RouterBiasApplyContext {
	readonly expectedParentPolicyHash: string;
	readonly expectedScope: string;
	readonly expectedSpecVersion: string;
	readonly expectedEvaluatorVersion: string;
	/** When set, apply requires an exact matching N23 formal verification digest. */
	readonly requiredVerificationDigest?: string;
	/** Parent snapshot restored when apply is refused or aborted. */
	readonly rollbackSnapshot?: RouterBiasSnapshot | null;
}

export type RouterBiasApplyBlocker =
	| "malformed_snapshot"
	| "malformed_approval"
	| "approval_missing"
	| "policy_hash_mismatch"
	| "parent_policy_mismatch"
	| "scope_mismatch"
	| "spec_version_mismatch"
	| "evaluator_version_mismatch"
	| "verification_digest_mismatch";

export interface RouterBiasApplyDecision {
	readonly allowed: boolean;
	/** Policy hash active after this decision (candidate hash if allowed, parent hash on refusal). */
	readonly activePolicyHash: string;
	readonly candidatePolicyHash: string | null;
	readonly appliedSnapshot: RouterBiasSnapshot | null;
	readonly blockers: readonly RouterBiasApplyBlocker[];
}

export interface RouterBiasApprovedEnvelope {
	readonly snapshot: RouterBiasSnapshot;
	readonly approval: RouterBiasPolicyApproval;
}

/**
 * Host-computed canonical content hash of a `RouterBiasSnapshot`.
 * Any change to `biasSteps`, `nStrong`, `nTotal`, counts, or cell keys changes this hash
 * even when `sourceRecordDigest` stays unchanged.
 */
export function computeRouterBiasPolicyHash(snapshot: RouterBiasSnapshot): string {
	const canonicalCells = [...snapshot.biasCells]
		.map((cell) => ({
			predictedClass: cell.predictedClass,
			laneType: cell.laneType,
			lenBucket: cell.lenBucket,
			hadFence: cell.hadFence,
			hadDiff: cell.hadDiff,
			biasSteps: cell.biasSteps,
			nStrong: cell.nStrong,
			nTotal: cell.nTotal,
		}))
		.sort((a, b) => {
			const ka = `${a.predictedClass}|${a.laneType}|${a.lenBucket}|${a.hadFence}|${a.hadDiff}`;
			const kb = `${b.predictedClass}|${b.laneType}|${b.lenBucket}|${b.hadFence}|${b.hadDiff}`;
			return ka < kb ? -1 : ka > kb ? 1 : 0;
		});
	const canonical = JSON.stringify({
		schemaVersion: snapshot.schemaVersion,
		sourceRecordDigest: snapshot.sourceRecordDigest,
		consideredCount: snapshot.consideredCount,
		droppedCount: snapshot.droppedCount,
		biasCells: canonicalCells,
	});
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function isRouterBiasPolicyApproval(value: unknown): value is RouterBiasPolicyApproval {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	if (v.schemaVersion !== ROUTER_BIAS_APPROVAL_SCHEMA_VERSION) return false;
	if (typeof v.policyContentHash !== "string" || !SHA256_HEX.test(v.policyContentHash)) return false;
	if (typeof v.parentPolicyHash !== "string" || !PARENT_HASH_PATTERN.test(v.parentPolicyHash)) return false;
	if (typeof v.scope !== "string" || !VERSION_TOKEN.test(v.scope)) return false;
	if (typeof v.specVersion !== "string" || !VERSION_TOKEN.test(v.specVersion)) return false;
	if (typeof v.evaluatorVersion !== "string" || !VERSION_TOKEN.test(v.evaluatorVersion)) return false;
	if (typeof v.approvalEvidenceDigest !== "string" || !SHA256_HEX.test(v.approvalEvidenceDigest)) return false;
	if (
		v.verificationDigest !== undefined &&
		(typeof v.verificationDigest !== "string" || !SHA256_HEX.test(v.verificationDigest))
	) {
		return false;
	}
	if (typeof v.approved !== "boolean") return false;
	return true;
}

/**
 * Verify that `approval` binds the host-recomputed content hash of `snapshot` and matches
 * the active parent policy, scope, spec/evaluator versions, and optional verification digest.
 * Fails closed to the parent policy on any mismatch.
 */
export function verifyApprovedRouterBiasSnapshot(
	snapshot: unknown,
	approval: unknown,
	context: RouterBiasApplyContext,
): RouterBiasApplyDecision {
	const fallbackSnapshot = context.rollbackSnapshot ?? null;
	if (!isRouterBiasSnapshot(snapshot)) {
		return {
			allowed: false,
			activePolicyHash: context.expectedParentPolicyHash,
			candidatePolicyHash: null,
			appliedSnapshot: fallbackSnapshot,
			blockers: ["malformed_snapshot"],
		};
	}

	const candidatePolicyHash = computeRouterBiasPolicyHash(snapshot);
	if (!isRouterBiasPolicyApproval(approval)) {
		return {
			allowed: false,
			activePolicyHash: context.expectedParentPolicyHash,
			candidatePolicyHash,
			appliedSnapshot: fallbackSnapshot,
			blockers: ["malformed_approval"],
		};
	}

	const blockers: RouterBiasApplyBlocker[] = [];
	if (!approval.approved) blockers.push("approval_missing");
	if (approval.policyContentHash !== candidatePolicyHash) blockers.push("policy_hash_mismatch");
	if (approval.parentPolicyHash !== context.expectedParentPolicyHash) blockers.push("parent_policy_mismatch");
	if (approval.scope !== context.expectedScope) blockers.push("scope_mismatch");
	if (approval.specVersion !== context.expectedSpecVersion) blockers.push("spec_version_mismatch");
	if (approval.evaluatorVersion !== context.expectedEvaluatorVersion) blockers.push("evaluator_version_mismatch");
	if (
		context.requiredVerificationDigest !== undefined &&
		approval.verificationDigest !== context.requiredVerificationDigest
	) {
		blockers.push("verification_digest_mismatch");
	}

	if (blockers.length > 0) {
		return {
			allowed: false,
			activePolicyHash: context.expectedParentPolicyHash,
			candidatePolicyHash,
			appliedSnapshot: fallbackSnapshot,
			blockers,
		};
	}

	return {
		allowed: true,
		activePolicyHash: candidatePolicyHash,
		candidatePolicyHash,
		appliedSnapshot: snapshot,
		blockers: [],
	};
}

/**
 * Parse an untrusted JSON envelope `{ snapshot, approval }` and enforce all N21 apply-time bindings.
 * Never throws; returns a fail-closed decision restoring the parent policy on any error.
 */
export function parseApprovedRouterBiasEnvelope(raw: string, context: RouterBiasApplyContext): RouterBiasApplyDecision {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {
			allowed: false,
			activePolicyHash: context.expectedParentPolicyHash,
			candidatePolicyHash: null,
			appliedSnapshot: context.rollbackSnapshot ?? null,
			blockers: ["malformed_snapshot"],
		};
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return {
			allowed: false,
			activePolicyHash: context.expectedParentPolicyHash,
			candidatePolicyHash: null,
			appliedSnapshot: context.rollbackSnapshot ?? null,
			blockers: ["malformed_snapshot"],
		};
	}
	const record = parsed as Record<string, unknown>;
	const snapshot = typeof record.snapshot === "string" ? parseRouterBiasSnapshot(record.snapshot) : record.snapshot;
	return verifyApprovedRouterBiasSnapshot(snapshot, record.approval, context);
}

/**
 * Deterministic rollback transition from an active candidate back to its parent policy.
 */
export function rollbackRouterBiasPolicy(
	parentPolicyHash: string,
	rollbackSnapshot: RouterBiasSnapshot | null,
): { readonly activePolicyHash: string; readonly appliedSnapshot: RouterBiasSnapshot | null } {
	return {
		activePolicyHash: parentPolicyHash,
		appliedSnapshot: rollbackSnapshot,
	};
}
