import { describe, expect, it } from "vitest";
import { nodeVersionOk } from "../src/node-version.ts";

describe("nodeVersionOk", () => {
	it("rejects Node versions below engines.node", () => {
		expect(nodeVersionOk("18.19.1")).toBe(false);
		expect(nodeVersionOk("22.18.9")).toBe(false);
	});

	it("accepts the minimum and newer versions", () => {
		expect(nodeVersionOk("22.19.0")).toBe(true);
		expect(nodeVersionOk("22.22.0")).toBe(true);
		expect(nodeVersionOk("26.12.1")).toBe(true);
	});
});
