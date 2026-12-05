import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	computeAdaptiveMemoryRecordCap,
	evaluateAdaptiveRoutingAndMemory,
} from "../src/core/adaptive-routing-memory-controller.ts";
import type { RouterTaskPromotionEvidence } from "../src/core/reasoning-router-task-promotion.ts";
import { prepareMemoryRecord } from "../src/core/verified-memory-record.ts";

function validEvidence(overrides: Partial<RouterTaskPromotionEvidence> = {}): RouterTaskPromotionEvidence {
	return {
		baselineKind: "frozen_reference",
		goldRegression: {
			heldInBaselineCorrect: 168,
			heldInCandidateCorrect: 168,
			heldInTotal: 168,
			holdoutBaselineCorrect: 42,
			holdoutCandidateCorrect: 42,
			holdoutTotal: 42,
		},
		frozenTasks: {
			baseline: {
				policyHash: "a".repeat(64),
				evaluationVersion: "v1",
				partition: "holdout",
				acceptedAttempts: 12,
				verifiedPasses: 8,
				verifiedFails: 3,
				falseCompletions: 1,
				aborted: 0,
				totalRetries: 2,
				comparableCostAttempts: 12,
				comparableCostUsd: 1.2,
				unknownPricingAttempts: 0,
				totalLatencyMs: 14_400,
				meanLatencyMs: 1200,
				duplicateAttempts: 0,
				staleGenerationDropped: 0,
				holdoutMismatchDropped: 0,
				malformedDropped: 0,
			},
			candidate: {
				policyHash: "b".repeat(64),
				evaluationVersion: "v1",
				partition: "holdout",
				acceptedAttempts: 12,
				verifiedPasses: 11,
				verifiedFails: 1,
				falseCompletions: 0,
				aborted: 0,
				totalRetries: 1,
				comparableCostAttempts: 12,
				comparableCostUsd: 0.96,
				unknownPricingAttempts: 0,
				totalLatencyMs: 11_400,
				meanLatencyMs: 950,
				duplicateAttempts: 0,
				staleGenerationDropped: 0,
				holdoutMismatchDropped: 0,
				malformedDropped: 0,
			},
		},
		policyContentHash: "b".repeat(64),
		verificationDigest: "c".repeat(64),
		humanApproved: true,
		...overrides,
	};
}

describe("P2-1: measured telemetry -> adaptive routing & memory optimization", () => {
	let memDir: string;

	beforeEach(() => {
		memDir = mkdtempSync(join(tmpdir(), "omk-p2-1-mem-"));
	});

	afterEach(() => {
		rmSync(memDir, { recursive: true, force: true });
	});

	it("tightens adaptive memory record cap monotonically under RSS pressure", () => {
		expect(
			computeAdaptiveMemoryRecordCap({
				rssBytes: 200,
				rssBudgetBytes: 1000,
				baseMaxRecords: 100,
				minMaxRecords: 20,
			}),
		).toBe(100);
		expect(
			computeAdaptiveMemoryRecordCap({
				rssBytes: 850,
				rssBudgetBytes: 1000,
				baseMaxRecords: 100,
				minMaxRecords: 20,
			}),
		).toBe(60);
		expect(
			computeAdaptiveMemoryRecordCap({
				rssBytes: 1000,
				rssBudgetBytes: 1000,
				baseMaxRecords: 100,
				minMaxRecords: 20,
			}),
		).toBe(20);
	});

	it("promotes approved verified routing policy with rollback pointer and vetoes gold regression or missing approval", () => {
		const promoted = evaluateAdaptiveRoutingAndMemory({
			currentPolicyHash: "a".repeat(64),
			routingEvidence: validEvidence(),
			memoryPressure: { rssBytes: 500, rssBudgetBytes: 1000, baseMaxRecords: 100, minMaxRecords: 20 },
		});
		expect(promoted.routing.action).toBe("promote");
		expect(promoted.routing.nextPolicyHash).toBe("b".repeat(64));
		expect(promoted.routing.rollbackPolicyHash).toBe("a".repeat(64));

		const goldVeto = evaluateAdaptiveRoutingAndMemory({
			currentPolicyHash: "a".repeat(64),
			routingEvidence: validEvidence({
				goldRegression: {
					heldInBaselineCorrect: 168,
					heldInCandidateCorrect: 167,
					heldInTotal: 168,
					holdoutBaselineCorrect: 42,
					holdoutCandidateCorrect: 42,
					holdoutTotal: 42,
				},
			}),
			memoryPressure: { rssBytes: 500, rssBudgetBytes: 1000, baseMaxRecords: 100, minMaxRecords: 20 },
		});
		expect(goldVeto.routing.action).toBe("hold");
		expect(goldVeto.routing.nextPolicyHash).toBe("a".repeat(64));
		expect(goldVeto.routing.verdict.blockers).toContain("gold_held_in_regression");

		const unapproved = evaluateAdaptiveRoutingAndMemory({
			currentPolicyHash: "a".repeat(64),
			routingEvidence: validEvidence({ humanApproved: false }),
			memoryPressure: { rssBytes: 500, rssBudgetBytes: 1000, baseMaxRecords: 100, minMaxRecords: 20 },
		});
		expect(unapproved.routing.action).toBe("hold");
		expect(unapproved.routing.verdict.blockers).toContain("human_approval_missing");
	});

	it("evicts earliest-expiring verified records to meet adaptive RSS cap while preserving EACCES unreadable records", () => {
		const sourceFile = join(memDir, "src.ts");
		writeFileSync(sourceFile, "export const x = 1;\n", "utf8");
		const wsId = "a".repeat(64);
		const rec1 = prepareMemoryRecord(memDir, wsId, { path: "src.ts", startLine: 1, endLine: 1, ttlMs: 10_000 });
		const rec2 = prepareMemoryRecord(memDir, wsId, { path: "src.ts", startLine: 1, endLine: 1, ttlMs: 20_000 });
		const rec3 = prepareMemoryRecord(memDir, wsId, { path: "src.ts", startLine: 1, endLine: 1, ttlMs: 30_000 });
		const records: Record<string, unknown> = {
			[`${rec1.id}.json`]: rec1,
			[`${rec2.id}.json`]: rec2,
			[`${rec3.id}.json`]: rec3,
		};
		const filenames = [...Object.keys(records), "r4-unreadable.json"];
		for (const name of filenames) {
			writeFileSync(join(memDir, name), "{}\n", "utf8");
		}

		const result = evaluateAdaptiveRoutingAndMemory({
			currentPolicyHash: "a".repeat(64),
			routingEvidence: validEvidence(),
			memoryPressure: { rssBytes: 1000, rssBudgetBytes: 1000, baseMaxRecords: 10, minMaxRecords: 2 },
			memoryPrune: {
				workspaceRoot: memDir,
				directory: memDir,
				filenames,
				nowMs: rec1.createdAt + 1_000,
				hasTombstone: () => false,
				readPrivateRecord: (path) => {
					const name = path.split("/").pop() ?? "";
					if (name === "r4-unreadable.json") {
						throw Object.assign(new Error("permission denied"), { code: "EACCES" });
					}
					return records[name];
				},
			},
		});

		expect(result.memory.targetMaxRecords).toBe(2);
		expect(result.memory.prune?.preservedUnverified).toBe(1);
		expect(result.memory.prune?.removedBudgetEvicted).toBe(2);
		expect(result.memory.prune?.kept).toBe(2);
	});
});
