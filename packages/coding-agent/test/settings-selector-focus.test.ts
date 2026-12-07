import { CURSOR_MARKER, isFocusable } from "omk-tui";
import { describe, expect, it } from "vitest";
import { SettingsSelectorComponent } from "../src/modes/interactive/components/settings-selector.ts";
import { statusPaneLayout } from "../src/modes/interactive/components/status-pane-layout.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

describe("SettingsSelectorComponent focus and statusPaneLayout resilience", () => {
	it("implements Focusable and forwards focus to its search input for IME cursor placement", () => {
		initTheme();
		const noop = () => {};
		const selector = new SettingsSelectorComponent(
			{
				autoCompact: true,
				showImages: true,
				imageWidthCells: 40,
				autoResizeImages: true,
				blockImages: false,
				enableSkillCommands: true,
				steeringMode: "one-at-a-time",
				followUpMode: "one-at-a-time",
				transport: "sse",
				httpIdleTimeoutMs: 60_000,
				thinkingLevel: "medium",
				availableThinkingLevels: ["off", "medium", "high"],
				currentTheme: "dark",
				availableThemes: ["dark", "light"],
				hideThinkingBlock: false,
				collapseChangelog: false,
				enableInstallTelemetry: false,
				doubleEscapeAction: "tree",
				treeFilterMode: "default",
				showHardwareCursor: false,
				editorPaddingX: 1,
				autocompleteMaxVisible: 5,
				quietStartup: false,
				footerSystemMetrics: false,
				clearOnShrink: false,
				showTerminalProgress: true,
				warnings: {},
			},
			{
				onAutoCompactChange: noop,
				onShowImagesChange: noop,
				onImageWidthCellsChange: noop,
				onAutoResizeImagesChange: noop,
				onBlockImagesChange: noop,
				onEnableSkillCommandsChange: noop,
				onSteeringModeChange: noop,
				onFollowUpModeChange: noop,
				onTransportChange: noop,
				onHttpIdleTimeoutMsChange: noop,
				onThinkingLevelChange: noop,
				onThemeChange: noop,
				onHideThinkingBlockChange: noop,
				onCollapseChangelogChange: noop,
				onEnableInstallTelemetryChange: noop,
				onDoubleEscapeActionChange: noop,
				onTreeFilterModeChange: noop,
				onShowHardwareCursorChange: noop,
				onEditorPaddingXChange: noop,
				onAutocompleteMaxVisibleChange: noop,
				onQuietStartupChange: noop,
				onFooterSystemMetricsChange: noop,
				onClearOnShrinkChange: noop,
				onShowTerminalProgressChange: noop,
				onWarningsChange: noop,
				onCancel: noop,
			},
		);

		expect(isFocusable(selector)).toBe(true);
		selector.focused = true;
		expect(selector.focused).toBe(true);
		const lines = selector.render(80);
		expect(lines.some((line) => line.includes(CURSOR_MARKER))).toBe(true);
	});

	it("preserves plain lines without box-drawing frame delimiters in statusPaneLayout", () => {
		initTheme();
		const out = statusPaneLayout(["top-frame", "unframed status line", "bottom-frame"], 40);
		expect(out.some((line) => line.includes("unframed status line"))).toBe(true);
	});
});
