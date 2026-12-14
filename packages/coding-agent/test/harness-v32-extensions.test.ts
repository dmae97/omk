import { describe, expect, it } from "vitest";
import { collectHarnessV32Extensions, HARNESS_V32_EXTENSION_SPECS } from "../src/core/harness-v32-extensions.ts";
import { L1_AFTER_EDIT_ENV } from "../src/core/l1-after-edit-trigger.ts";
import { WPL_TOOL_GUARD_ENV } from "../src/core/wpl-pre-tool-guard-extension.ts";

describe("Harness v3.2 opt-in extension registry", () => {
	it("returns empty list when flags are off (G0 parity) and activates all specs under OMK_HARNESS_V32=1", () => {
		expect(collectHarnessV32Extensions({})).toEqual([]);
		expect(collectHarnessV32Extensions({ OMK_HARNESS_V32: "1" })).toHaveLength(HARNESS_V32_EXTENSION_SPECS.length);
		expect(collectHarnessV32Extensions({ [L1_AFTER_EDIT_ENV]: "1" })).toHaveLength(1);
		expect(collectHarnessV32Extensions({ [WPL_TOOL_GUARD_ENV]: "1" })).toHaveLength(1);
		expect(collectHarnessV32Extensions({ OMK_HARNESS_V32: "1", [L1_AFTER_EDIT_ENV]: "0" })).toHaveLength(
			HARNESS_V32_EXTENSION_SPECS.length - 1,
		);
	});
});
