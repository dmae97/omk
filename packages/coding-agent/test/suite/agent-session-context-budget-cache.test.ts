import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "omk-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextBudgetCacheProviderV2 } from "../../src/core/context-budget-governor-v2.ts";
import type { ResourceLoader } from "../../src/index.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, type Harness } from "./harness.ts";

const CONTEXT_GOVERNOR_ENV = "OMK_CONTEXT_GOVERNOR";
const MAX_PROMPT_TOKENS_ENV = "OMK_CONTEXT_GOVERNOR_MAX_PROMPT_TOKENS";
const CACHE_DIR_ENV = "OMK_CONTEXT_GOVERNOR_CACHE_DIR";

/** Plans this session has computed instead of taking them from its cache. */
function countPlansWritten(harness: Harness): () => number {
	const { _contextBudgetCacheProvider: provider } = harness.session as unknown as {
		_contextBudgetCacheProvider: ContextBudgetCacheProviderV2;
	};
	const write = vi.spyOn(provider, "writePlan");
	return () => write.mock.calls.length;
}

function rebuildSystemPrompt(harness: Harness): string {
	harness.session.setActiveToolsByName(harness.session.getActiveToolNames());
	return harness.session.systemPrompt;
}

describe("AgentSession context-budget cache", () => {
	beforeEach(() => {
		vi.stubEnv(CONTEXT_GOVERNOR_ENV, "1");
		vi.stubEnv(MAX_PROMPT_TOKENS_ENV, undefined);
		vi.stubEnv(CACHE_DIR_ENV, undefined);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("reuses the plan cache when rebuilding a system prompt in one session", async () => {
		const harness = await createHarness();
		try {
			const plansWritten = countPlansWritten(harness);
			rebuildSystemPrompt(harness);
			expect(plansWritten()).toBe(0);
			harness.session.setActiveToolsByName(["read"]);
			expect(plansWritten()).toBe(1);
		} finally {
			harness.cleanup();
		}
	});

	it("keeps the system prompt byte-identical when cached plans expire", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const harness = await createHarness();
		try {
			const first = harness.session.systemPrompt;
			for (const minutes of [1, 5, 6, 11]) {
				vi.setSystemTime(Date.now() + minutes * 60_000);
				expect(rebuildSystemPrompt(harness), `after ${minutes} more minutes`).toBe(first);
			}
		} finally {
			vi.useRealTimers();
			harness.cleanup();
		}
	});

	describe("instruction files on disk", () => {
		const resourceLoader = (): ResourceLoader => ({
			...createTestResourceLoader(),
			getAgentsFiles: () => ({ agentsFiles: [{ path: "/agent-home/AGENTS.md", content: "PRIVATE GLOBAL RULE" }] }),
		});

		it("leaves no copy of global instructions in the project", async () => {
			const harness = await createHarness({ resourceLoader: resourceLoader() });
			try {
				expect(harness.session.systemPrompt).toContain("PRIVATE GLOBAL RULE");
				harness.session.dispose();
				expect(existsSync(join(harness.tempDir, ".omk"))).toBe(false);
			} finally {
				harness.cleanup();
			}
		});

		it("persists only into a folder the user names", async () => {
			const dir = mkdtempSync(join(tmpdir(), "omk-budget-cache-"));
			vi.stubEnv(CACHE_DIR_ENV, dir);
			const harness = await createHarness({ resourceLoader: resourceLoader() });
			try {
				harness.session.dispose();
				expect(readFileSync(join(dir, "representations.json"), "utf8")).toContain("PRIVATE GLOBAL RULE");
			} finally {
				harness.cleanup();
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	it("rebuilds query-aware context for the current user turn", async () => {
		vi.stubEnv(MAX_PROMPT_TOKENS_ENV, "100000");
		const baseLoader = createTestResourceLoader();
		const skills = Array.from({ length: 40 }, (_, index) => ({
			name: `skill-${index}`,
			description: index === 39 ? "query-unique-7f1e framework cache audit specialist" : `generic skill ${index}`,
			filePath: `/skills/skill-${index}/SKILL.md`,
			baseDir: `/skills/skill-${index}`,
			sourceInfo: {
				source: "test",
				scope: "project" as const,
				origin: "top-level" as const,
				path: `/skills/skill-${index}`,
			},
			disableModelInvocation: false,
			contentHash: `hash-${index}`,
		}));
		const resourceLoader = {
			...baseLoader,
			getSkills: () => ({ skills, diagnostics: [] }),
		} satisfies ResourceLoader;
		const harness = await createHarness({ resourceLoader });
		let providerSystemPrompt = "";
		try {
			expect(harness.session.systemPrompt).not.toContain("<name>skill-39</name>");
			harness.setResponses([
				(context) => {
					providerSystemPrompt = context.systemPrompt ?? "";
					return fauxAssistantMessage("ok");
				},
			]);

			await harness.session.prompt("query-unique-7f1e framework cache audit");

			expect(providerSystemPrompt).toContain("<name>skill-39</name>");
		} finally {
			harness.cleanup();
		}
	});

	it("enables the context budget from global settings without an environment variable", async () => {
		vi.stubEnv(CONTEXT_GOVERNOR_ENV, undefined);
		const harness = await createHarness({ settings: { contextBudget: { enabled: true } } });
		try {
			expect(harness.session.systemPrompt).toContain("<context_budget>");
		} finally {
			harness.cleanup();
		}
	});

	it("lets an environment opt-out disable the global context budget", async () => {
		vi.stubEnv(CONTEXT_GOVERNOR_ENV, "0");
		const harness = await createHarness({ settings: { contextBudget: { enabled: true } } });
		try {
			expect(harness.session.systemPrompt).not.toContain("<context_budget>");
		} finally {
			harness.cleanup();
		}
	});
});
