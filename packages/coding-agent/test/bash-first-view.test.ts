import { afterEach, describe, expect, it, vi } from "vitest";
import { createBashTool } from "../src/core/tools/bash.ts";

describe("bash output on first view", () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each(["0", "1"])("returns every line below the output limit with OMK_TIERED_COMPACTION=%s", async (tiered) => {
		vi.stubEnv("OMK_TIERED_COMPACTION", tiered);
		const result = await createBashTool(process.cwd()).execute("call", { command: "seq -f 'row %04g filler' 1 330" });
		const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		expect(new Set(text.match(/row \d{4}/g)).size).toBe(330);
	});
});
