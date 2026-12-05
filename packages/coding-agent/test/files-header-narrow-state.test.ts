import { beforeAll, describe, expect, it } from "vitest";
import { filesSidebarDisplayState } from "../src/modes/interactive/components/files-sidebar-tree.ts";
import { renderOmkStatusHeader } from "../src/modes/interactive/components/omk-status-header.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { hitTestOmkHeaderChips } from "../src/modes/interactive/todos-visibility.ts";

const base = {
	version: "3.0.1",
	modelLabel: "anthropic/claude-opus-5-5",
	thinkingLevel: "max",
	runState: "ok" as const,
	runLabel: "idle",
	verifyState: "unknown" as const,
	verifyLabel: "unverified",
	contextPercent: 0,
	contextWindowTokens: 1_000_000,
	cwdLabel: "/tmp/repo",
	gitBranch: "main",
	planBadge: undefined,
	mcpReady: 0,
	mcpTotal: 0,
	herdrActive: false,
	todosVisible: false,
};

beforeAll(() => {
	initTheme(undefined, false);
});

describe("files header chip reflects whether the sidebar is actually drawn", () => {
	it("reports narrow when an open or collapsed sidebar does not fit the terminal", () => {
		expect(filesSidebarDisplayState("open", 79, 30)).toBe("narrow");
		expect(filesSidebarDisplayState("collapsed", 140, 10)).toBe("narrow");
		expect(filesSidebarDisplayState("open", 140, 36)).toBe("open");
		expect(filesSidebarDisplayState("collapsed", 140, 36)).toBe("collapsed");
		expect(filesSidebarDisplayState("hidden", 79, 30)).toBe("hidden");
	});

	it("does not claim the sidebar is open when it is too narrow to draw", () => {
		const row = renderOmkStatusHeader({ ...base, filesSidebarMode: "narrow" }, 79)[0] ?? "";
		expect(row).not.toContain("◧ Files ◂");
		expect(row).toContain("◧ Files (narrow)");
	});

	it("hit-tests the todos chip after the wider narrow files chip", () => {
		// "┌─ " starts at col 1; "◧ Files (narrow)" spans cols 4-19, then 2 spaces, todos at col 22.
		expect(hitTestOmkHeaderChips(4, 0, "narrow")).toBe("files");
		expect(hitTestOmkHeaderChips(19, 0, "narrow")).toBe("files");
		expect(hitTestOmkHeaderChips(22, 0, "narrow")).toBe("todos");
	});
});
