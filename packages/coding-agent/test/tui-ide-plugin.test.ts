import { describe, expect, it, vi } from "vitest";
import {
	isTuiIdePluginEnabled,
	resolveTuiIdePluginStatus,
	runWithTuiIdePlugin,
	TUI_IDE_PLUGIN_MANIFEST,
} from "../src/modes/interactive/tui-ide-plugin.ts";

describe("optional omk-tui-ide plugin boundary", () => {
	it("disables TUI IDE overlays under OMK_TUI_IDE_PLUGIN=0 or OMK_MINIMAL_CLI=1", () => {
		expect(TUI_IDE_PLUGIN_MANIFEST.id).toBe("omk-tui-ide");
		expect(isTuiIdePluginEnabled({})).toBe(true);
		expect(isTuiIdePluginEnabled({ OMK_TUI_IDE_PLUGIN: "0" })).toBe(false);
		expect(isTuiIdePluginEnabled({ OMK_TUI_IDE_PLUGIN: "minimal" })).toBe(false);
		expect(isTuiIdePluginEnabled({ OMK_MINIMAL_CLI: "1" })).toBe(false);
		expect(resolveTuiIdePluginStatus({ OMK_TUI_IDE_PLUGIN: "0" }).mode).toBe("lean-core");

		const mount = vi.fn(() => ({ mounted: true }));
		expect(runWithTuiIdePlugin(mount, { OMK_TUI_IDE_PLUGIN: "0" })).toBeUndefined();
		expect(mount).not.toHaveBeenCalled();
		expect(runWithTuiIdePlugin(mount, {})).toEqual({ mounted: true });
		expect(mount).toHaveBeenCalledTimes(1);
	});
});
