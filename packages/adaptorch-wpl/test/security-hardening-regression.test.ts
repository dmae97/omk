import { describe, expect, it } from "vitest";
import { POLICY_FLAG, parseDiffPaths, pathMatchesApprovedScope, runFastWall } from "../src/policy-wall.ts";
import { signWallReceipt, verifyWallReceipt } from "../src/receipt-signature.ts";
import { buildVerificationDigest } from "../src/signed-receipt.ts";
import { evaluateWorkPacketPreToolGuard } from "../src/work-packet-guard.ts";

describe("adaptorch-wpl boundary hardening regressions", () => {
	it("fails closed on NaN or negative turn and wall-clock budgets", () => {
		const nanTurns = evaluateWorkPacketPreToolGuard(
			{ max_turns: 5, max_wall_sec: 60 },
			{ toolName: "edit", targetPaths: ["src/a.ts"], isMutating: true, turnsElapsed: Number.NaN, wallSecElapsed: 1 },
		);
		expect(nanTurns.allowed).toBe(false);
		expect(nanTurns.violation).toBe("max_turns_exceeded");

		const nanWall = evaluateWorkPacketPreToolGuard(
			{ max_turns: 5, max_wall_sec: 60 },
			{ toolName: "edit", targetPaths: ["src/a.ts"], isMutating: true, turnsElapsed: 1, wallSecElapsed: Number.NaN },
		);
		expect(nanWall.allowed).toBe(false);
		expect(nanWall.violation).toBe("max_wall_sec_exceeded");

		const nanPolicy = evaluateWorkPacketPreToolGuard(
			{ max_turns: Number.NaN },
			{ toolName: "edit", targetPaths: ["src/a.ts"], isMutating: true, turnsElapsed: 0, wallSecElapsed: 0 },
		);
		expect(nanPolicy.allowed).toBe(false);
	});

	it("blocks inner dot-segment and NUL-byte forbidden_globs bypasses", () => {
		const dotSeg = evaluateWorkPacketPreToolGuard(
			{ forbidden_globs: [".git/config", ".git/hooks/**"] },
			{ toolName: "write", targetPaths: [".git/./config"], isMutating: true, turnsElapsed: 0, wallSecElapsed: 0 },
		);
		expect(dotSeg.allowed).toBe(false);
		expect(dotSeg.violation).toBe("forbidden_glob");

		const nulByte = evaluateWorkPacketPreToolGuard(
			{ forbidden_globs: [".git/config"] },
			{
				toolName: "write",
				targetPaths: ["src/a.ts\0.git/config"],
				isMutating: true,
				turnsElapsed: 0,
				wallSecElapsed: 0,
			},
		);
		expect(nulByte.allowed).toBe(false);
		expect(nulByte.violation).toBe("path_traversal");
	});

	it("blocks path traversal and out-of-scope deletions in policy wall", () => {
		expect(pathMatchesApprovedScope("src/../.git/hooks/pre-commit", ["src/**"])).toBe(false);

		const traversalWall = runFastWall({
			diffText: [
				"--- a/src/../.git/hooks/pre-commit",
				"+++ b/src/../.git/hooks/pre-commit",
				"@@ -1 +1 @@",
				"+echo pwn",
			].join("\n"),
			approvedWriteScope: ["src/**"],
		});
		expect(traversalWall.flags).toContain(POLICY_FLAG.CANDIDATE_LEAK_SUSPECT);
		expect(traversalWall.flags).toContain(POLICY_FLAG.NON_NEGOTIABLE_BLOCKING);

		const deleteDiff = ["--- a/.git/hooks/pre-commit", "+++ /dev/null", "@@ -1 +0,0 @@", "-#!/bin/sh"].join("\n");
		expect(parseDiffPaths(deleteDiff)).toContain(".git/hooks/pre-commit");
		const deleteWall = runFastWall({ diffText: deleteDiff, approvedWriteScope: ["src/**"] });
		expect(deleteWall.flags).toContain(POLICY_FLAG.CANDIDATE_LEAK_SUSPECT);
		expect(deleteWall.flags).toContain(POLICY_FLAG.NON_NEGOTIABLE_BLOCKING);
	});

	it("rejects empty signing secret and mismatched signature algorithm", () => {
		const digest = buildVerificationDigest({ patchText: "diff", wallVersion: "v1" });
		expect(() => signWallReceipt({ digest, wallVersion: "v1", secret: "" })).toThrow();

		const valid = signWallReceipt({
			digest,
			wallVersion: "v1",
			secret: "test-key",
			signedAt: "2026-01-01T00:00:00.000Z",
		});
		expect(
			verifyWallReceipt({
				signed: { ...valid, algorithm: "none" as unknown as "hmac-sha256-hex" },
				secret: "test-key",
			}),
		).toBe(false);
		expect(verifyWallReceipt({ signed: valid, secret: "" })).toBe(false);
	});
});
