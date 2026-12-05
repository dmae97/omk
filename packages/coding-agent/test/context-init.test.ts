import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bootstrapEmptyProjectContext, runInitCli } from "../src/commands/init-cli.ts";
import { loadProjectContextFiles } from "../src/core/resource-loader.ts";

const templatesDir = fileURLToPath(new URL("../examples/context", import.meta.url));
let root: string;
let agentDir: string;
let lines: string[];

function initialize(args = ["init", "--global"]) {
	return runInitCli(args, { agentDir, templatesDir, writeLine: (line) => lines.push(line) });
}

const AUTO_PSTACK = { OMK_AUTO_PSTACK: "1" };
const BOOTSTRAP = { OMK_PROJECT_CONTEXT_BOOTSTRAP: "1" };

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "omk-context-init-"));
	agentDir = join(root, "agent");
	lines = [];
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("user context initialization", () => {
	it("creates no files in an empty Git repository unless OMK_PROJECT_CONTEXT_BOOTSTRAP=1", () => {
		const workspace = join(root, "empty-default");
		mkdirSync(workspace);
		expect(spawnSync("git", ["init", "--quiet", workspace]).status).toBe(0);
		expect(runInitCli([], { cwd: workspace, agentDir, env: {}, writeLine: (line) => lines.push(line) })).toEqual({
			handled: false,
			exitCode: 0,
		});
		expect(readdirSync(workspace)).toEqual([".git"]);
		expect(lines).toEqual([]);
	});

	it("installs nothing on a bare launch unless OMK_AUTO_PSTACK=1", () => {
		const workspace = join(root, "plain-user-repo");
		mkdirSync(workspace);
		expect(spawnSync("git", ["init", "--quiet", workspace]).status).toBe(0);
		writeFileSync(join(workspace, "README.md"), "Existing project\n");
		expect(runInitCli([], { cwd: workspace, agentDir, env: {}, writeLine: (line) => lines.push(line) })).toEqual({
			handled: false,
			exitCode: 0,
		});
		expect(readdirSync(workspace).sort()).toEqual([".git", "README.md"]);
		expect(existsSync(join(agentDir, "agents"))).toBe(false);
		expect(lines).toEqual([]);
	});

	it("installs missing global agents on a bare launch and preserves edits", () => {
		const options = { cwd: root, agentDir, env: AUTO_PSTACK, writeLine: (line: string) => lines.push(line) };
		expect(runInitCli([], options)).toEqual({ handled: false, exitCode: 0 });
		const agent = join(agentDir, "agents", "pstack-poteto-agent.md");
		expect(readFileSync(agent, "utf8")).toContain("pstack-poteto-agent");
		writeFileSync(agent, "custom agent");
		expect(runInitCli([], options)).toEqual({ handled: false, exitCode: 0 });
		expect(readFileSync(agent, "utf8")).toBe("custom agent");
	});

	it("continues launch and warns when the global agents directory is unsafe", () => {
		mkdirSync(agentDir);
		writeFileSync(join(agentDir, "agents"), "keep");
		const outcome = runInitCli([], { cwd: root, agentDir, env: AUTO_PSTACK, writeLine: (line) => lines.push(line) });
		expect(outcome).toEqual({ handled: false, exitCode: 0 });
		expect(readFileSync(join(agentDir, "agents"), "utf8")).toBe("keep");
		expect(lines.join("\n")).toContain("pstack");
		expect(lines.join("\n")).toContain(`pstack destination is not a real directory: ${join(agentDir, "agents")}`);
		expect(lines.join("\n")).not.toContain("(unknown)");
	});

	it("leaves unrelated CLI arguments unhandled", () => {
		// Given a normal model prompt, when dispatching it to setup.
		const outcome = initialize(["--print", "explain init"]);
		// Then it remains available to the normal CLI without file I/O.
		expect(outcome).toEqual({ handled: false, exitCode: 0 });
		expect(readdirSync(root)).toEqual([]);
		expect(lines).toEqual([]);
	});

	it("prints help without touching the config", () => {
		// Given no config directory, when asking for help.
		const outcome = initialize(["init", "--help"]);
		// Then help succeeds without creating directories.
		expect(outcome).toEqual({ handled: true, exitCode: 0 });
		expect(lines.join("\n")).toContain("Usage: omk init --global");
		expect(readdirSync(root)).toEqual([]);
	});

	it.each([{ args: ["init"] }, { args: ["init", "--force"] }])("rejects unsupported invocation $args", ({ args }) => {
		// Given unsupported arguments, when dispatching setup directly.
		const outcome = initialize(args);
		// Then no setup work is performed.
		expect(outcome.exitCode).toBe(2);
		expect(readdirSync(root)).toEqual([]);
	});

	it("previews all templates without creating a directory", () => {
		// Given a missing config, when previewing setup directly.
		const outcome = initialize(["init", "--global", "--dry-run"]);
		// Then every template is previewed without writes.
		expect(outcome.exitCode).toBe(0);
		expect(lines.filter((line) => line.startsWith("Would create:"))).toHaveLength(3);
		expect(readdirSync(root)).toEqual([]);
	});

	it("preserves a file created concurrently after planning", () => {
		// Given another writer creates INTERNET.md after the first setup file.
		const outcome = runInitCli(["init", "--global"], {
			agentDir,
			templatesDir,
			writeLine: (line) => {
				lines.push(line);
				if (line.startsWith("Created:") && line.includes("AGENTS.md")) {
					writeFileSync(join(agentDir, "INTERNET.md"), "# Concurrent policy\n");
				}
			},
		});
		// When creation meets that file, then the concurrent bytes survive.
		expect(outcome.exitCode).toBe(0);
		expect(readFileSync(join(agentDir, "INTERNET.md"), "utf8")).toBe("# Concurrent policy\n");
		expect(lines.some((line) => line.startsWith("Preserved concurrent file:"))).toBe(true);
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports write permission failures", () => {
		// Given a non-writable destination owned by the current user.
		mkdirSync(agentDir, { mode: 0o500 });
		try {
			// When creating context, then a real filesystem failure is reported.
			const outcome = initialize();
			expect(outcome.exitCode).toBe(1);
			expect(lines.join("\n")).toContain("EACCES");
			expect(readdirSync(agentDir)).toEqual([]);
		} finally {
			chmodSync(agentDir, 0o700);
		}
	});

	it.each(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD", "Claude.md"])(
		"preserves the existing %s entry point without creating competing entry points",
		(name) => {
			// Given an existing user entry point with deliberate content.
			mkdirSync(agentDir);
			writeFileSync(join(agentDir, name), "# User-owned context\n");
			// When installing missing defaults.
			const outcome = initialize();
			// Then the web companion and bundled agents are added without shadowing the entry point.
			expect(outcome.exitCode).toBe(0);
			expect(readdirSync(agentDir).sort()).toEqual([name, "INTERNET.md", "agents"].sort());
			expect(readFileSync(join(agentDir, name), "utf8")).toBe("# User-owned context\n");
		},
	);

	it("preserves edits and creates no backups or duplicates on repeated setup", () => {
		// Given a completed setup that the user customized.
		initialize();
		writeFileSync(join(agentDir, "AGENTS.md"), "# Custom instructions\n");
		writeFileSync(join(agentDir, "INTERNET.md"), "# Custom network policy\n");
		// When setup runs again.
		const outcome = initialize();
		// Then user content is unchanged and the inventory is stable.
		expect(outcome.exitCode).toBe(0);
		expect(readdirSync(agentDir).sort()).toEqual(["AGENTS.md", "CLAUDE.md", "INTERNET.md", "agents"]);
		expect(readFileSync(join(agentDir, "AGENTS.md"), "utf8")).toBe("# Custom instructions\n");
		expect(readFileSync(join(agentDir, "INTERNET.md"), "utf8")).toBe("# Custom network policy\n");
	});

	it("reports missing bundled templates before creating any destination files", () => {
		// Given an incomplete package whose first template is still present.
		const brokenTemplates = join(root, "templates");
		mkdirSync(brokenTemplates);
		writeFileSync(join(brokenTemplates, "AGENTS.md"), "# Incomplete package\n");
		// When setup attempts to read the complete template set.
		const outcome = runInitCli(["init", "--global"], {
			agentDir,
			templatesDir: brokenTemplates,
			writeLine: (line) => lines.push(line),
		});
		// Then it fails without even creating the target directory.
		expect(outcome.exitCode).toBe(1);
		expect(readdirSync(root)).toEqual(["templates"]);
		expect(lines.join("\n")).toContain("ENOENT");
	});

	it("refuses an agent path that is a regular file", () => {
		// Given a non-directory destination.
		writeFileSync(agentDir, "existing file");
		// When setup is requested.
		const outcome = initialize();
		// Then that file is preserved and the failure is explicit.
		expect(outcome.exitCode).toBe(1);
		expect(readFileSync(agentDir, "utf8")).toBe("existing file");
	});

	it.skipIf(process.platform === "win32")("refuses a symlinked agent directory", () => {
		// Given an agent directory pointing elsewhere.
		const outside = join(root, "outside");
		mkdirSync(outside);
		symlinkSync(outside, agentDir, "dir");
		// When setup is requested.
		const outcome = initialize();
		// Then the destination is not followed or written.
		expect(outcome.exitCode).toBe(1);
		expect(readdirSync(outside)).toEqual([]);
	});

	it.skipIf(process.platform === "win32")("preserves dangling entry-point symlinks", () => {
		// Given a dangling symlink managed by the user's dotfiles setup.
		mkdirSync(agentDir);
		symlinkSync(join(root, "absent.md"), join(agentDir, "CLAUDE.md"));
		// When setup is requested.
		const outcome = initialize();
		// Then it does not shadow that symlink with a new AGENTS.md.
		expect(outcome.exitCode).toBe(0);
		expect(readdirSync(agentDir).sort()).toEqual(["CLAUDE.md", "INTERNET.md", "agents"]);
	});

	it.skipIf(process.platform === "win32")("creates owner-only files and directory on POSIX", () => {
		// Given an empty config, when setup runs.
		initialize();
		// Then initial context does not expose future personal edits to other users.
		expect(statSync(agentDir).mode & 0o777).toBe(0o700);
		for (const name of ["AGENTS.md", "CLAUDE.md", "INTERNET.md"]) {
			expect(statSync(join(agentDir, name)).mode & 0o777).toBe(0o600);
		}
		expect(statSync(join(agentDir, "agents")).mode & 0o777).toBe(0o700);
	});

	it("loads only the installed global AGENTS entry point through the real loader", () => {
		// Given an initialized config and a workspace with project-specific instructions.
		initialize();
		const workspace = join(root, "project");
		mkdirSync(workspace);
		writeFileSync(join(workspace, "AGENTS.md"), "# Project instructions\n");
		// When the real loader discovers context (without executing extensions).
		const files = loadProjectContextFiles({ cwd: workspace, agentDir });
		// Then INTERNET stays on-demand and CLAUDE does not duplicate the global instructions.
		expect(files.filter((file) => file.isGlobal).map((file) => file.path)).toEqual([join(agentDir, "AGENTS.md")]);
		expect(files.at(-1)?.path).toBe(join(workspace, "AGENTS.md"));
	});

	it("loads standard project documents from the repository root without duplicating compatibility files", () => {
		// Given a repository with product and agent documents at its root.
		const workspace = join(root, "project");
		const nested = join(workspace, "src", "feature");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(workspace, "AGENTS.md"), "# Project instructions\n");
		writeFileSync(join(workspace, "CLAUDE.md"), "@AGENTS.md\n");
		writeFileSync(join(workspace, "INTERNET.md"), "# On-demand network policy\n");
		writeFileSync(join(workspace, "README.md"), "# Not an instruction document\n");
		for (const name of ["PRD.md", "ARCHITECTURE.md", "DESIGN.md", "RULES.md", "TASKS.md", "PROGRESS.md"]) {
			writeFileSync(join(workspace, name), `# ${name}\n`);
		}
		// When loading context from a nested working directory.
		const files = loadProjectContextFiles({ cwd: nested, agentDir });
		// Then the canonical project documents load once, while compatibility and on-demand files stay out.
		expect(files.map((file) => file.path)).toEqual(
			["AGENTS.md", "PRD.md", "ARCHITECTURE.md", "DESIGN.md", "RULES.md", "TASKS.md", "PROGRESS.md"].map((name) =>
				join(workspace, name),
			),
		);
	});

	it("bootstraps a bare interactive launch only in an empty Git repository", () => {
		const projectTemplates = fileURLToPath(new URL("../examples/project-context", import.meta.url));
		const workspace = join(root, "empty-repo");
		mkdirSync(workspace);
		const initialized = spawnSync("git", ["init", "--quiet", workspace], { encoding: "utf8" });
		expect(initialized.status).toBe(0);

		const outcome = bootstrapEmptyProjectContext([], {
			cwd: workspace,
			agentDir,
			templatesDir: projectTemplates,
			env: BOOTSTRAP,
			writeLine: (line) => lines.push(line),
		});
		expect(outcome).toEqual({ ran: true, exitCode: 0 });
		expect(readdirSync(workspace).sort()).toEqual(
			[
				".git",
				".omk",
				"AGENTS.md",
				"ARCHITECTURE.md",
				"CLAUDE.md",
				"DESIGN.md",
				"PRD.md",
				"PROGRESS.md",
				"RULES.md",
				"TASKS.md",
			].sort(),
		);
	});

	it.skipIf(process.platform === "win32")(
		"rejects unsafe destinations before creating project context and explains recovery",
		() => {
			const projectTemplates = fileURLToPath(new URL("../examples/project-context", import.meta.url));
			const workspace = join(root, "recover-project");
			const outside = join(root, "outside");
			mkdirSync(workspace);
			mkdirSync(outside);
			symlinkSync(outside, join(workspace, ".omk"), "dir");
			const options = {
				cwd: workspace,
				agentDir,
				templatesDir: projectTemplates,
				writeLine: (line: string) => lines.push(line),
			};
			expect(runInitCli(["init", "--project"], options).exitCode).toBe(1);
			expect(lines.join("\n")).toContain("rerun omk init --project");
			expect(readdirSync(workspace)).toEqual([".omk"]);
			rmSync(join(workspace, ".omk"));
			expect(runInitCli(["init", "--project"], options).exitCode).toBe(0);
			expect(statSync(join(workspace, ".omk", "agents", "pstack-poteto-agent.md")).isFile()).toBe(true);
		},
	);

	it("rejects a conflicting user skill before writing project documents", () => {
		const projectTemplates = fileURLToPath(new URL("../examples/project-context", import.meta.url));
		const workspace = join(root, "conflict-project");
		const userSkill = join(agentDir, "skills", "custom");
		mkdirSync(workspace);
		mkdirSync(userSkill, { recursive: true });
		writeFileSync(
			join(userSkill, "SKILL.md"),
			"---\nname: pstack-how\ndescription: Existing user skill\n---\nKeep me.\n",
		);
		const result = runInitCli(["init", "--project"], {
			cwd: workspace,
			agentDir,
			templatesDir: projectTemplates,
			writeLine: (line) => lines.push(line),
		});
		expect(result.exitCode).toBe(1);
		expect(lines.join("\n")).toContain("Pstack skill name conflicts: pstack-how");
		expect(readdirSync(workspace)).toEqual([]);
	});

	it("continues a bare launch when a pstack collision prevents automatic setup", () => {
		const projectTemplates = fileURLToPath(new URL("../examples/project-context", import.meta.url));
		const workspace = join(root, "bare-conflict");
		const userSkill = join(agentDir, "skills", "custom");
		mkdirSync(workspace);
		mkdirSync(userSkill, { recursive: true });
		expect(spawnSync("git", ["init", "--quiet", workspace]).status).toBe(0);
		writeFileSync(
			join(userSkill, "SKILL.md"),
			"---\nname: pstack-how\ndescription: Existing user skill\n---\nKeep me.\n",
		);
		const options = {
			cwd: workspace,
			agentDir,
			templatesDir: projectTemplates,
			env: BOOTSTRAP,
			writeLine: (line: string) => lines.push(line),
		};
		expect(runInitCli([], options)).toEqual({ handled: false, exitCode: 0 });
		expect(lines.join("\n")).toContain("Automatic project setup failed. Continuing normal launch");
		expect(readdirSync(workspace)).toEqual([".git"]);
	});

	it("installs pstack on bare launch in an existing Git project without creating context documents", () => {
		const workspace = join(root, "existing-repo");
		mkdirSync(workspace);
		expect(spawnSync("git", ["init", "--quiet", workspace]).status).toBe(0);
		writeFileSync(join(workspace, "README.md"), "Existing project\n");
		const result = runInitCli([], {
			cwd: workspace,
			agentDir,
			env: AUTO_PSTACK,
			writeLine: (line) => lines.push(line),
		});
		expect(result).toEqual({ handled: false, exitCode: 0 });
		expect(existsSync(join(workspace, ".omk", "skills", "pstack", "poteto-mode", "SKILL.md"))).toBe(true);
		expect(existsSync(join(workspace, "AGENTS.md"))).toBe(false);
	});

	it("does not repeat preserved pstack notices on a subsequent bare launch", () => {
		const workspace = join(root, "quiet-existing-project");
		mkdirSync(workspace);
		writeFileSync(join(workspace, "package.json"), "{}\n");
		const options = { cwd: workspace, agentDir, env: AUTO_PSTACK, writeLine: (line: string) => lines.push(line) };
		runInitCli([], options);
		lines.length = 0;
		expect(runInitCli([], options)).toEqual({ handled: false, exitCode: 0 });
		expect(lines).toEqual([]);
		runInitCli(["init", "--project"], options);
		expect(lines.join("\n")).toContain("Preserved pstack skills:");
		expect(lines.join("\n")).toContain("Project agents require explicit project scope");
	});

	it("installs pstack in a non-Git project with a project manifest", () => {
		const workspace = join(root, "manifest-project");
		mkdirSync(workspace);
		writeFileSync(join(workspace, "package.json"), "{}\n");
		runInitCli([], { cwd: workspace, agentDir, env: AUTO_PSTACK, writeLine: (line) => lines.push(line) });
		expect(existsSync(join(workspace, ".omk", "skills", "pstack", "poteto-mode", "SKILL.md"))).toBe(true);
		expect(existsSync(join(workspace, "AGENTS.md"))).toBe(false);
	});

	it("keeps bare-launch failure behavior for missing project context templates", () => {
		const workspace = join(root, "bare-missing-templates");
		mkdirSync(workspace);
		expect(spawnSync("git", ["init", "--quiet", workspace]).status).toBe(0);
		const result = runInitCli([], {
			cwd: workspace,
			agentDir,
			templatesDir: join(root, "missing-templates"),
			env: BOOTSTRAP,
			writeLine: (line) => lines.push(line),
		});
		expect(result).toEqual({ handled: true, exitCode: 1 });
		expect(lines.join("\n")).not.toContain("Continuing normal launch");
		expect(readdirSync(workspace)).toEqual([".git"]);
	});

	it("honors the launcher's bare-interactive marker after lean arguments are injected", () => {
		const projectTemplates = fileURLToPath(new URL("../examples/project-context", import.meta.url));
		const workspace = join(root, "marked-empty-repo");
		mkdirSync(workspace);
		expect(spawnSync("git", ["init", "--quiet", workspace]).status).toBe(0);
		const outcome = bootstrapEmptyProjectContext(["-ne"], {
			cwd: workspace,
			agentDir,
			templatesDir: projectTemplates,
			env: { ...BOOTSTRAP, OMK_BARE_INTERACTIVE: "1" },
			writeLine: (line) => lines.push(line),
		});
		expect(outcome).toEqual({ ran: true, exitCode: 0 });
		expect(readdirSync(workspace)).toContain("PRD.md");
	});

	it("does not bootstrap non-empty repositories, non-Git directories, or opted-out launches", () => {
		const projectTemplates = fileURLToPath(new URL("../examples/project-context", import.meta.url));
		const workspace = join(root, "project");
		mkdirSync(workspace);
		writeFileSync(join(workspace, "README.md"), "# Existing project\n");
		const cases = [
			{ cwd: workspace, args: [] as string[], env: {} },
			{ cwd: root, args: [] as string[], env: {} },
			{ cwd: workspace, args: ["--print"], env: {} },
			{ cwd: workspace, args: [] as string[], env: { OMK_PROJECT_CONTEXT_BOOTSTRAP: "0" } },
		];
		for (const testCase of cases) {
			expect(
				bootstrapEmptyProjectContext(testCase.args, {
					cwd: testCase.cwd,
					templatesDir: projectTemplates,
					env: testCase.env,
					writeLine: (line) => lines.push(line),
				}),
			).toEqual({ ran: false, exitCode: 0 });
		}
		expect(readdirSync(workspace)).toEqual(["README.md"]);
	});

	it("ships a portable project template set", () => {
		const projectTemplates = fileURLToPath(new URL("../examples/project-context", import.meta.url));
		const names = readdirSync(projectTemplates).sort();
		expect(names).toEqual(
			[
				"AGENTS.md",
				"ARCHITECTURE.md",
				"CLAUDE.md",
				"DESIGN.md",
				"PRD.md",
				"PROGRESS.md",
				"RULES.md",
				"TASKS.md",
			].sort(),
		);
		for (const name of names) {
			const text = readFileSync(join(projectTemplates, name), "utf8");
			expect(text).not.toMatch(/\/(?:home|Users)\/[^/\s]+|[A-Z]:\\Users\\/);
			expect(text.length).toBeLessThan(6000);
		}
	});

	it("ships a portable template set with no machine-specific absolute paths", () => {
		// Given the actual package templates, when checking their distribution contract.
		const names = readdirSync(templatesDir).sort();
		// Then exactly the public set is present, small, and independent of a maintainer home.
		expect(names).toEqual(["AGENTS.md", "CLAUDE.md", "INTERNET.md"]);
		for (const name of names) {
			const text = readFileSync(join(templatesDir, name), "utf8");
			expect(text).not.toMatch(/\/(?:home|Users)\/[^/\s]+|[A-Z]:\\Users\\/);
			expect(text.length).toBeLessThan(6000);
		}
		expect(readFileSync(join(templatesDir, "CLAUDE.md"), "utf8")).toMatch(/^@AGENTS\.md$/m);
	});
});
