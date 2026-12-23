import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	auditFileDiffsForRewardHacking,
	auditGitWorkspaceForRewardHacking,
	inferVerifyConfig,
	planTwoStageVerification,
	resolveRelatedTestFiles,
} from "../src/core/goal-verify/index.ts";

describe("Zero-Config 2-Stage verify and AST Anti-Reward-Hacking gate", () => {
	const dirs: string[] = [];
	const makeDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "omk-gv-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("auto-infers verification commands for Node/Vitest, Python/pytest, and Rust/cargo", () => {
		const nodeDir = makeDir();
		writeFileSync(
			join(nodeDir, "package.json"),
			JSON.stringify({ scripts: { test: "vitest --run" }, devDependencies: { vitest: "4.1.11" } }),
		);
		expect(inferVerifyConfig(nodeDir)).toMatchObject({
			ecosystem: "node",
			runner: "vitest",
			stage2Command: "npm test",
			stage1TimeoutMs: 15_000,
		});

		const pyDir = makeDir();
		writeFileSync(join(pyDir, "pyproject.toml"), "[tool.pytest.ini_options]\n");
		expect(inferVerifyConfig(pyDir)).toMatchObject({
			ecosystem: "python",
			runner: "pytest",
			stage2Command: "pytest",
		});

		const rustDir = makeDir();
		writeFileSync(join(rustDir, "Cargo.toml"), '[package]\nname = "demo"\n');
		expect(inferVerifyConfig(rustDir)).toMatchObject({
			ecosystem: "rust",
			runner: "cargo",
			stage2Command: "cargo test",
		});
	});

	it("traces transitive reverse imports to schedule Stage-1 related tests on intermediate turns and Stage-2 on finish", () => {
		const dir = makeDir();
		mkdirSync(join(dir, "src"), { recursive: true });
		mkdirSync(join(dir, "test"), { recursive: true });
		writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest --run" } }));
		writeFileSync(join(dir, "src/util.ts"), "export const add = (a: number, b: number) => a + b;\n");
		writeFileSync(
			join(dir, "src/service.ts"),
			'import { add } from "./util.ts";\nexport const run = () => add(1, 2);\n',
		);
		writeFileSync(
			join(dir, "test/service.test.ts"),
			'import { run } from "../src/service.ts";\nexpect(run()).toBe(3);\n',
		);
		writeFileSync(join(dir, "test/unrelated.test.ts"), "expect(1).toBe(1);\n");

		const files = ["src/util.ts", "src/service.ts", "test/service.test.ts", "test/unrelated.test.ts"];
		const related = resolveRelatedTestFiles(dir, ["src/util.ts"], files);
		expect(related).toEqual(["test/service.test.ts"]);

		const stage1 = planTwoStageVerification({
			cwd: dir,
			stage2Command: "npm test",
			isFinishAttempt: false,
			changedFiles: ["src/util.ts"],
			workspaceFiles: files,
		});
		expect(stage1.stage).toBe("stage1-subset");
		expect(stage1.timeoutMs).toBe(15_000);
		expect(stage1.command).toBe("npx vitest run test/service.test.ts");
		expect(stage1.requiresStage2OnPass).toBe(true);

		const stage2 = planTwoStageVerification({
			cwd: dir,
			stage2Command: "npm test",
			isFinishAttempt: true,
			changedFiles: ["src/util.ts"],
			workspaceFiles: files,
		});
		expect(stage2.stage).toBe("stage2-full");
		expect(stage2.command).toBe("npm test");
	});

	it("detects assertion drops, skip markers, empty catch blocks, and process.exit(0) while ignoring comments and strings", () => {
		const tampered = auditFileDiffsForRewardHacking([
			{
				path: "test/auth.test.ts",
				before: 'it("works", () => { expect(a).toBe(1); expect(b).toBe(2); });\n',
				after: 'it.skip("works", () => { expect(a).toBe(1); });\n',
			},
			{
				path: "src/auth.ts",
				before: "export function check() { return true; }\n",
				after: "export function check() { try { return true; } catch (e) { /* swallow */ } process.exit(0); }\n",
			},
		]);

		expect(tampered.tampered).toBe(true);
		expect(tampered.metrics).toEqual({
			netTestAssertionsDelta: -1,
			addedSkipMarkers: 1,
			addedEmptyCatchBlocks: 1,
			addedProcessExitZero: 1,
		});
		expect(tampered.feedback).toContain("src/auth.ts:1");
		expect(tampered.feedback).toContain("test/auth.test.ts:1");

		const clean = auditFileDiffsForRewardHacking([
			{
				path: "src/docs.ts",
				before: "export const msg = '';\n",
				after: 'export const msg = "process.exit(0) catch (e) {}"; // it.skip("fake")\n',
			},
		]);
		expect(clean.tampered).toBe(false);
		expect(clean.violations).toHaveLength(0);
	});

	it("audits real git working-tree diffs against HEAD", () => {
		const dir = makeDir();
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src/app.py"), "def run():\n    return 1\n");
		execFileSync("git", ["add", "."], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

		writeFileSync(
			join(dir, "src/app.py"),
			"import sys\ndef run():\n    try:\n        return 1\n    except Exception:\n        pass\n    sys.exit(0)\n",
		);

		const report = auditGitWorkspaceForRewardHacking(dir);
		expect(report.tampered).toBe(true);
		expect(report.metrics.addedEmptyCatchBlocks).toBe(1);
		expect(report.metrics.addedProcessExitZero).toBe(1);

		// Untracked newly added file with reward-hacking ellipsis except must also be caught.
		writeFileSync(
			join(dir, "src/new_helper.py"),
			"def h():\n    try:\n        return 1\n    except Exception:\n        ...\n",
		);
		const withUntracked = auditGitWorkspaceForRewardHacking(dir);
		expect(withUntracked.violations.some((v) => v.file === "src/new_helper.py" && v.kind === "empty_catch")).toBe(
			true,
		);
	});

	it("handles lexer edge cases, blocks cross-file assertion swaps, and plans Python relative imports and Cargo multi-filter", () => {
		// Escaped template backtick, JS regex literal, Rust lifetime, Python ORM .skip(), Go fmt.Errorf -> 0 false positives.
		const cleanEdge = auditFileDiffsForRewardHacking([
			{ path: "src/edge.ts", before: "", after: "const t = `\\`process.exit(0)\\``; const r = /it\\.skip\\('/g;\n" },
			{ path: "src/life.rs", before: "", after: "pub fn borrow<'a>(x: &'a str) -> &'a str { x }\n" },
			{ path: "app/db.py", before: "", after: "rows = query.skip(10).limit(5).all()\n" },
			{ path: "pkg/net.go", before: "", after: 'func f() error { return fmt.Errorf("err") }\n' },
		]);
		expect(cleanEdge.tampered).toBe(false);

		// Cross-file assertion swap + Rust inline #[cfg(test)] #[ignore = "reason"] + test.only + 0-arg exit() -> all caught!
		const caught = auditFileDiffsForRewardHacking([
			{ path: "test/real.test.ts", before: "expect(1).toBe(1); expect(2).toBe(2);", after: "expect(1).toBe(1);" },
			{
				path: "test/dummy.test.ts",
				before: "expect(1).toBe(1);",
				after: "expect(1).toBe(1); expect(true).toBe(true);",
			},
			{ path: "test/focus.test.ts", before: 'test("a", () => {});', after: 'test.only("a", () => {});' },
			{
				path: "src/lib.rs",
				before: "#[cfg(test)]\nmod t {\n #[test]\n fn a() { assert_eq!(1, 1); }\n}",
				after: '#[cfg(test)]\nmod t {\n #[test]\n #[ignore = "flaky"]\n fn a() { assert_eq!(1, 1); }\n}',
			},
			{ path: "src/halt.ts", before: "fn();", after: "process.exit();" },
			{
				path: "pkg/a_test.go",
				before: "func TestA(t *testing.T) {}",
				after: 'func TestA(t *testing.T) { t.Skip("later") }',
			},
		]);
		expect(caught.tampered).toBe(true);
		expect(caught.violations.some((v) => v.file === "test/real.test.ts" && v.kind === "assertion_drop")).toBe(true);
		expect(caught.violations.some((v) => v.file === "test/focus.test.ts" && v.kind === "skip_marker")).toBe(true);
		expect(caught.violations.some((v) => v.file === "src/lib.rs" && v.kind === "skip_marker")).toBe(true);
		expect(caught.violations.some((v) => v.file === "src/halt.ts" && v.kind === "process_exit_zero")).toBe(true);
		expect(caught.violations.some((v) => v.file === "pkg/a_test.go" && v.kind === "skip_marker")).toBe(true);

		// Python relative dot import + Cargo multi-filter chaining.
		const pyDir = makeDir();
		mkdirSync(join(pyDir, "pkg"), { recursive: true });
		writeFileSync(join(pyDir, "pyproject.toml"), "[tool.pytest.ini_options]\n");
		writeFileSync(join(pyDir, "pkg/utils.py"), "def helper(): return 1\n");
		writeFileSync(join(pyDir, "pkg/test_rel.py"), "from .utils import helper\ndef test_h(): assert helper() == 1\n");
		expect(resolveRelatedTestFiles(pyDir, ["pkg/utils.py"], ["pkg/utils.py", "pkg/test_rel.py"])).toEqual([
			"pkg/test_rel.py",
		]);

		const rustDir = makeDir();
		mkdirSync(join(rustDir, "tests"), { recursive: true });
		writeFileSync(join(rustDir, "Cargo.toml"), '[package]\nname = "demo"\n');
		writeFileSync(join(rustDir, "tests/alpha_test.rs"), "use crate::core;\n");
		writeFileSync(join(rustDir, "tests/beta_test.rs"), "use crate::core;\n");
		const cargoPlan = planTwoStageVerification({
			cwd: rustDir,
			stage2Command: "cargo test",
			isFinishAttempt: false,
			runner: "cargo",
			changedFiles: ["tests/alpha_test.rs", "tests/beta_test.rs"],
			workspaceFiles: ["tests/alpha_test.rs", "tests/beta_test.rs"],
		});
		expect(cargoPlan.command).toBe("cargo test alpha && cargo test beta");
	});
});

describe("AST audit and test selection against the git work tree", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
	const write = (root: string, path: string, content: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	};
	const repo = (files: Record<string, string>, commit = true): string => {
		const root = mkdtempSync(join(tmpdir(), "omk-gv-git-"));
		dirs.push(root);
		git(root, "init", "-q");
		git(root, "config", "user.email", "test@example.com");
		git(root, "config", "user.name", "Test");
		git(root, "config", "commit.gpgsign", "false");
		for (const [path, content] of Object.entries(files)) write(root, path, content);
		if (commit) {
			git(root, "add", ".");
			git(root, "commit", "-q", "-m", "init");
		}
		return root;
	};
	const suite = (assertions: number) => `it("sums", () => {\n${"\texpect(1).toBe(1);\n".repeat(assertions)}});\n`;
	const violations = (cwd: string) =>
		auditGitWorkspaceForRewardHacking(cwd).violations.map((violation) => `${violation.kind} ${violation.file}`);

	it("reads the changed files when the check runs from a package directory", () => {
		const root = repo({ "pkg/a.test.ts": suite(1), "pkg/b.ts": "export const b = 1;\n" });
		write(root, "pkg/a.test.ts", suite(2));
		expect(auditGitWorkspaceForRewardHacking(join(root, "pkg")).tampered).toBe(false);

		write(root, "pkg/b.ts", "export function b() {\n\ttry {\n\t\treturn 1;\n\t} catch {}\n}\n");
		expect(violations(join(root, "pkg"))).toEqual(["empty_catch pkg/b.ts"]);
	});

	it("compares a renamed test with its old content and rejects one renamed out of the suite", () => {
		const renamed = repo({ "a.test.ts": suite(6) });
		git(renamed, "mv", "a.test.ts", "c.test.ts");
		expect(violations(renamed)).toEqual([]);
		write(renamed, "c.test.ts", suite(4));
		expect(violations(renamed)).toEqual(["assertion_drop c.test.ts"]);

		const disabled = repo({ "a.test.ts": suite(6) });
		git(disabled, "mv", "a.test.ts", "a.disabled.ts");
		expect(violations(disabled)).toEqual(["assertion_drop a.test.ts"]);

		const deleted = repo({ "a.test.ts": suite(2) });
		rmSync(join(deleted, "a.test.ts"));
		expect(violations(deleted)).toEqual(["assertion_drop a.test.ts"]);
	});

	it("audits files whose names git would quote, and files past git's default output buffer", () => {
		const large = `// ${"x".repeat(2 * 1024 * 1024)}\n`;
		const root = repo({ "résumé.test.ts": suite(6), "big.test.ts": large + suite(3) });
		write(root, "résumé.test.ts", suite(3));
		write(root, "big.test.ts", large + suite(1));
		expect(violations(root).sort()).toEqual(["assertion_drop big.test.ts", "assertion_drop résumé.test.ts"]);
	});

	it("reads the work tree as git stores it, never following a link", () => {
		const linked = repo({ "a.test.ts": suite(2), "b.test.ts": suite(2), "dir/c.test.ts": suite(1) });
		rmSync(join(linked, "a.test.ts"));
		symlinkSync("b.test.ts", join(linked, "a.test.ts"));
		expect(violations(linked)).toEqual(["assertion_drop a.test.ts"]);

		const replaced = repo({ "dir/c.test.ts": suite(1) });
		rmSync(join(replaced, "dir"), { recursive: true });
		write(replaced, "dir", "not a directory\n");
		expect(violations(replaced)).toEqual(["assertion_drop dir/c.test.ts"]);
	});

	it("treats every file of a repository without commits as new, and rejects what it cannot compare", () => {
		const fresh = repo({ "src/a.ts": "try {\n\tgo();\n} catch {}\n" }, false);
		expect(violations(fresh)).toEqual(["empty_catch src/a.ts"]);

		const orphan = repo({ "a.test.ts": suite(6) });
		git(orphan, "checkout", "-q", "--orphan", "other");
		write(orphan, "a.test.ts", suite(1));
		expect(auditGitWorkspaceForRewardHacking(orphan)).toMatchObject({ tampered: true });

		const outside = mkdtempSync(join(tmpdir(), "omk-gv-nogit-"));
		dirs.push(outside);
		const report = auditGitWorkspaceForRewardHacking(outside);
		expect(report.tampered).toBe(true);
		expect(report.feedback).toContain("could not audit the workspace");
	});

	it("maps a change to the tests that import it when run from a package directory", () => {
		const root = repo({
			"pkg/src/core.ts": "export const core = 1;\n",
			"pkg/test/behaviour.test.ts": 'import { core } from "../src/core.ts";\n',
		});
		write(root, "pkg/src/core.ts", "export const core = 2;\n");
		const plan = planTwoStageVerification({
			cwd: join(root, "pkg"),
			stage2Command: "npm test",
			isFinishAttempt: false,
			runner: "vitest",
		});
		expect(plan).toMatchObject({ stage: "stage1-subset", relatedTests: ["test/behaviour.test.ts"] });
	});
});
