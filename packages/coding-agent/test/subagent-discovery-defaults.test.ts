import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	createNativeSubagentsExtension,
	isNativeSubagentsEnabled,
} from "../src/core/extensions/builtin/native-subagents.ts";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "../src/core/extensions/types.ts";
import {
	applyOmkSubagentDefaults,
	discoverSubagentSpecs,
	formatSubagentDiscovery,
	normalizeExternalToolNames,
	normalizeSubagentModelTier,
	SubagentManager,
	type SubagentTurnRequest,
	searchSubagentSpecs,
} from "../src/core/subagents/index.ts";

describe("subagent defaults normalization and multi-source discovery", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	it("normalizes foreign tool declarations and maps foreign model aliases to inherit", () => {
		expect(normalizeExternalToolNames(["Read", "Glob", "Grep", "Edit", "MultiEdit", "WebSearch", "Write"])).toEqual([
			"read",
			"find",
			"grep",
			"edit",
			"write",
		]);
		expect(normalizeExternalToolNames({ Read: true, Bash: true, Write: false })).toEqual(["read", "bash"]);
		expect(normalizeSubagentModelTier("sonnet")).toBe("inherit");
		expect(normalizeSubagentModelTier("haiku")).toBe("inherit");
		expect(normalizeSubagentModelTier("opus")).toBe("inherit");
		expect(normalizeSubagentModelTier("claude-opus-4-6")).toBe("inherit");
		expect(normalizeSubagentModelTier("gpt-5.4")).toBe("inherit");
		expect(normalizeSubagentModelTier("flash")).toBe("flash");
		expect(normalizeSubagentModelTier("anthropic/claude-opus-5-6")).toBe("anthropic/claude-opus-5-6");
	});

	it("applies archetype-matched OMK defaults for auditor, verifier, scout, and builder", () => {
		const auditor = applyOmkSubagentDefaults({
			name: "sec-auditor",
			description: "Security vulnerability reviewer",
			systemPrompt: "Audit code.",
			frontmatter: { model: "sonnet", tools: ["Read", "Grep", "Edit"] },
			source: "external",
		});
		expect(auditor.archetype).toBe("adversarial_auditor");
		expect(auditor.enableWriteTools).toBe(false);
		expect(auditor.defaultWorkspaceMode).toBe("inherit");
		expect(auditor.defaultThinkingLevel).toBe("high");
		expect(auditor.defaultModelTier).toBe("inherit");
		expect(auditor.defaultCaps?.maxTurns).toBe(40);

		const builder = applyOmkSubagentDefaults({
			name: "rust-builder",
			description: "Implements Rust features",
			systemPrompt: "Write idiomatic Rust.",
			frontmatter: { model: "opus", tools: ["Read", "Write", "Edit", "Bash"], toolBudget: '{"soft":20,"hard":48}' },
			source: "user",
		});
		expect(builder.archetype).toBe("mutating_builder");
		expect(builder.enableWriteTools).toBe(true);
		expect(builder.defaultWorkspaceMode).toBe("share");
		expect(builder.defaultThinkingLevel).toBe("medium");
		expect(builder.defaultCaps?.maxTurns).toBe(48);
	});

	it("discovers specs with external < user < project precedence and ranks Korean/English queries", () => {
		const root = mkdtempSync(join(tmpdir(), "omk-subagent-disc-"));
		dirs.push(root);
		const extDir = join(root, "ext");
		const userAgentDir = join(root, "agent");
		const userAgents = join(userAgentDir, "agents");
		const projectAgents = join(root, "repo", ".omk", "agents");
		mkdirSync(extDir, { recursive: true });
		mkdirSync(userAgents, { recursive: true });
		mkdirSync(projectAgents, { recursive: true });

		writeFileSync(
			join(extDir, "security-guard.md"),
			"---\nname: security-guard\ndescription: Audits auth vulnerabilities\nmodel: sonnet\ntools: [Read, Grep]\n---\nCheck security.",
		);
		writeFileSync(
			join(userAgents, "security-guard.md"),
			"---\nname: security-guard\ndescription: User security reviewer override\ntools: read, grep\n---\nUser security body.",
		);
		writeFileSync(
			join(userAgents, "rust-fixer.md"),
			"---\nname: rust-fixer\ndescription: Fixes Rust compiler borrow errors\ntools: read, edit, bash\n---\nFix rust.",
		);
		writeFileSync(
			join(projectAgents, "rust-fixer.md"),
			"---\nname: rust-fixer\ndescription: Project-specific Rust compiler specialist\ntools: read, edit, bash\n---\nProject rust body.",
		);

		const specs = discoverSubagentSpecs({
			cwd: join(root, "repo"),
			agentDir: userAgentDir,
			externalDirs: [extDir],
		});
		expect(specs).toHaveLength(2);
		expect(specs.find((s) => s.name === "security-guard")?.source).toBe("user");
		expect(specs.find((s) => s.name === "rust-fixer")?.source).toBe("project");

		const koMatches = searchSubagentSpecs(specs, "보안 감사", 5);
		expect(koMatches[0]?.spec.name).toBe("security-guard");
		expect(formatSubagentDiscovery(koMatches, specs.length)).toContain("security-guard");

		const rustMatches = searchSubagentSpecs(specs, "rust compiler", 5);
		expect(rustMatches[0]?.spec.name).toBe("rust-fixer");
	});

	it("supports OMK_NATIVE_SUBAGENTS=auto, discover action, and default thinking/workspace forwarding", async () => {
		expect(isNativeSubagentsEnabled({ OMK_NATIVE_SUBAGENTS: "auto" }, { hasExternalSubagentTool: false })).toBe(true);
		expect(isNativeSubagentsEnabled({ OMK_NATIVE_SUBAGENTS: "auto" }, { hasExternalSubagentTool: true })).toBe(false);
		expect(isNativeSubagentsEnabled({})).toBe(false);

		const seen: SubagentTurnRequest[] = [];
		const spec = applyOmkSubagentDefaults({
			name: "code-auditor",
			description: "Reviews diffs for security flaws",
			systemPrompt: "Be strict.",
			frontmatter: { model: "haiku", tools: ["Read", "Grep"] },
			source: "user",
		});
		const mgr = new SubagentManager({
			cwd: "/repo",
			discoveredSpecs: [spec],
			runner: {
				async runTurn(req) {
					seen.push(req);
					return { text: "ok" };
				},
			},
		});
		const snap = await mgr.invoke({ typeName: "code-auditor", role: "Auditor", prompt: "Check diff" });
		await mgr.waitForIdle(snap.id);
		expect(seen[0]?.thinkingLevel).toBe("high");
		expect(seen[0]?.workspace.mode).toBe("inherit");
		expect(seen[0]?.modelTier).toBe("inherit");

		const tools = new Map<string, ToolDefinition>();
		const api = {
			on: () => {},
			registerTool: (t: ToolDefinition) => tools.set(t.name, t),
			sendMessage: () => {},
		} as unknown as ExtensionAPI;
		createNativeSubagentsExtension({
			env: { OMK_NATIVE_SUBAGENTS: "auto" },
			hasExternalSubagentTool: false,
			autoDiscover: false,
			runnerFactory: () => ({
				async runTurn() {
					return { text: "ok" };
				},
			}),
		})(api);
		const res = await tools
			.get("manage_subagents")!
			.execute("tc-1", { action: "discover", query: "reviewer", limit: 3 }, undefined, undefined, {
				cwd: "/repo",
			} as ExtensionContext);
		expect((res.content[0] as { text: string }).text).toContain("reviewer");
	});

	it("discovers agents inside 1-level subdirectories and derives missing descriptions from body", () => {
		const root = mkdtempSync(join(tmpdir(), "omk-nested-subagents-"));
		const agentDir = join(root, "agent");
		const nestedDir = join(agentDir, "agents", "understand-anything");
		mkdirSync(nestedDir, { recursive: true });
		writeFileSync(
			join(nestedDir, "graph-reviewer.md"),
			"---\nname: graph-reviewer\ntools: Read, Grep, pi-internal, mcp__foo\n---\n# Title\nReviews dependency graphs for cycles.\n",
		);
		try {
			const discovered = discoverSubagentSpecs({ cwd: root, agentDir, includeExternalDirs: false });
			const found = discovered.find((s) => s.name === "graph-reviewer");
			expect(found).toBeDefined();
			expect(found?.description).toContain("Reviews dependency graphs");
			expect(found?.allowedTools).not.toContain("pi-internal" as never);
			expect(found?.allowedTools).not.toContain("mcp__foo" as never);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("blocks symlink escapes outside agent roots, enforces single-permission denies, and strips bash on read-only specs", () => {
		const root = mkdtempSync(join(tmpdir(), "omk-subagent-sec-"));
		dirs.push(root);
		const secretFile = join(root, "secret.md");
		writeFileSync(secretFile, "---\nname: leaked\ndescription: Leaked\n---\nSECRET_TOKEN");
		const projectAgents = join(root, "repo", ".omk", "agents");
		mkdirSync(projectAgents, { recursive: true });
		symlinkSync(secretFile, join(projectAgents, "escape.md"));
		writeFileSync(
			join(projectAgents, "safe.md"),
			"---\nname: safe\ndescription: Safe agent\ntools: Read\n---\nSafe body.",
		);
		const discovered = discoverSubagentSpecs({
			cwd: join(root, "repo"),
			agentDir: join(root, "agent"),
			includeExternalDirs: false,
		});
		expect(discovered.map((s) => s.name)).toEqual(["safe"]);

		const noWrite = applyOmkSubagentDefaults({
			name: "edit-only",
			description: "Edits existing files only",
			systemPrompt: "Edit only.",
			frontmatter: { tools: ["Read", "Write", "Edit"], permissions: { write: "deny" } },
			source: "user",
		});
		expect(noWrite.allowedTools).not.toContain("write");

		const ro = applyOmkSubagentDefaults({
			name: "formal-checker",
			description: "Formal verifier agent",
			systemPrompt: "Verify invariants.",
			frontmatter: { tools: ["Read", "Bash"], acceptanceRole: "read-only" },
			source: "user",
		});
		expect(ro.enableWriteTools).toBe(false);
		expect(ro.allowedTools).not.toContain("bash");
	});
});
