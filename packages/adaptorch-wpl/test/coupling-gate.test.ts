import { describe, expect, it } from "vitest";
import { evaluateParallelWriteCoupling, MAX_PARALLEL_WRITE_COUPLING } from "../src/index.ts";

describe("AdaptOrch WPL coupling-density parallel write gate", () => {
	it("permits parallel writes when target files share zero dependencies (rho = 0 < 0.25)", () => {
		const decision = evaluateParallelWriteCoupling({
			nodes: [
				{ path: "src/a.ts", imports: ["./util-a"] },
				{ path: "src/b.ts", imports: ["./util-b"] },
				{ path: "src/c.ts", imports: ["./util-c"] },
				{ path: "src/d.ts", imports: ["./util-d"] },
			],
		});
		expect(decision.threshold).toBe(MAX_PARALLEL_WRITE_COUPLING);
		expect(decision.couplingDensity).toBe(0);
		expect(decision.allowedParallelWrite).toBe(true);
		expect(decision.downgradedTopology).toBe("parallel");
	});

	it("blocks parallel writes and downgrades to sequential when rho >= 0.25", () => {
		const decision = evaluateParallelWriteCoupling({
			nodes: [
				{ path: "src/auth.ts", imports: ["./types", "./session"] },
				{ path: "src/billing.ts", imports: ["./types", "./ledger"] },
				{ path: "src/cli.ts", imports: ["./args"] },
				{ path: "src/docs.ts", imports: ["./render"] },
			],
		});
		// 1 shared edge (auth <-> billing via ./types) over 4 vertices => rho = 0.25 >= 0.25
		expect(decision.sharedEdgeCount).toBe(1);
		expect(decision.vertexCount).toBe(4);
		expect(decision.couplingDensity).toBe(0.25);
		expect(decision.allowedParallelWrite).toBe(false);
		expect(decision.downgradedTopology).toBe("sequential");
		expect(decision.sharedDependencies).toContain("types");
	});

	it("counts direct inter-target imports and shared symbol couplings", () => {
		const decision = evaluateParallelWriteCoupling({
			nodes: [
				{ path: "src/core/parser.ts", imports: [], symbols: ["AstNode"] },
				{ path: "src/core/printer.ts", imports: ["src/core/parser"], symbols: ["AstNode"] },
			],
		});
		expect(decision.couplingDensity).toBe(0.5);
		expect(decision.allowedParallelWrite).toBe(false);
		expect(decision.downgradedTopology).toBe("sequential");
	});

	it("ignores node:* stdlib and bare third-party packages so unrelated files are not falsely coupled", () => {
		const decision = evaluateParallelWriteCoupling({
			nodes: [
				{ path: "src/a.ts", imports: ["node:fs", "node:path", "vitest"] },
				{ path: "src/b.ts", imports: ["node:fs", "node:path", "vitest"] },
			],
		});
		expect(decision.couplingDensity).toBe(0);
		expect(decision.allowedParallelWrite).toBe(true);
	});
});
