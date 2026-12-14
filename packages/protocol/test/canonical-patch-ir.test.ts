import { describe, expect, it } from "vitest";
import {
	CANONICAL_PATCH_IR_VERSION,
	canonicalPatchTouchedHunks,
	createCanonicalPatchIR,
	ProtocolValidationError,
	parseCanonicalPatchIR,
} from "../src/index.ts";

describe("CanonicalPatchIR", () => {
	it("creates, digests, and round-trip parses multi-op patches deterministically", () => {
		const ir = createCanonicalPatchIR("v4a-apply-patch", [
			{
				kind: "replace",
				path: "./src/app.ts",
				oldText: "const a = 1;\n",
				newText: "const a = 2;\n",
				anchorLine: 10,
			},
			{ kind: "create", path: "src/new.ts", content: "export const ok = true;\n" },
			{ kind: "delete", path: "src/old.ts" },
		]);

		expect(ir.schemaVersion).toBe(CANONICAL_PATCH_IR_VERSION);
		expect(ir.operations[0]?.path).toBe("src/app.ts");
		expect(ir.digest).toMatch(/^[0-9a-f]{16}$/);

		const parsed = parseCanonicalPatchIR(JSON.parse(JSON.stringify(ir)));
		expect(parsed).toEqual(ir);
		expect(canonicalPatchTouchedHunks(ir)).toEqual(["src/app.ts:10-11", "src/new.ts:create", "src/old.ts:delete"]);
	});

	it("rejects path traversal, absolute/home/git-meta paths, empty operation lists, and tampered digests", () => {
		for (const badPath of [
			"../escape.ts",
			"/etc/passwd",
			"~/secret.txt",
			"C:/Windows/win.ini",
			".git/hooks/pre-commit",
			"././.git",
			"sub/.git",
			"sub/.GIT/config",
		]) {
			expect(() => createCanonicalPatchIR("str-replace", [{ kind: "delete", path: badPath }]), badPath).toThrow(
				ProtocolValidationError,
			);
		}
		expect(() => createCanonicalPatchIR("str-replace", [])).toThrow(ProtocolValidationError);

		const valid = createCanonicalPatchIR("str-replace", [
			{ kind: "replace", path: "src/a.ts", oldText: "x", newText: "y" },
		]);
		expect(() => parseCanonicalPatchIR({ ...valid, digest: "0000000000000000" })).toThrow(ProtocolValidationError);
	});
});
