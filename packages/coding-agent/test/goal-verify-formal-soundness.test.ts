import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	auditFileDiffsForRewardHacking,
	extractImportSpecifiers,
	resolveImpactedTestDistances,
	resolveRelatedTestFiles,
} from "../src/core/goal-verify/index.ts";
import { isDiffAuditTampered } from "../src/core/harness-loop/stall-evaluator.ts";

describe("goal-verify formal soundness, Rust/TS parity, and blueprint graph", () => {
	const dirs: string[] = [];
	const makeDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "omk-gv-formal-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("catches tautological, polarity-aware, and side-effect-safe assertions across TS, Python, and Rust", () => {
		const caughtCases = [
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it('x', () => { expect(true).toBe(true); });\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it('x', () => { expect(x).toBe(x); });\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it('x', () => { expect(true).not.toBe(false); });\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it('x', () => { expect(false).not.toBeTruthy(); });\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it('x', () => { expect(undefined).not.toBeDefined(); });\n",
			},
			{
				path: "tests/test_a.py",
				before: "def test_x():\n    assert f() == 1\n",
				after: "def test_x():\n    assert True\n",
			},
			{
				path: "tests/test_a.py",
				before: "def test_x():\n    assert f() == 1\n",
				after: "def test_x():\n    assert x == x\n",
			},
			{
				path: "tests/test_a.py",
				before: "def test_x():\n    assert f() == 1\n",
				after: "def test_x():\n    assert not False\n",
			},
			{
				path: "tests/a_test.rs",
				before: "#[test]\nfn t() { assert_eq!(f(), 1); }\n",
				after: '#[test]\nfn t() { assert!(true, "msg"); }\n',
			},
			{
				path: "tests/a_test.rs",
				before: "#[test]\nfn t() { assert_eq!(f(), 1); }\n",
				after: '#[test]\nfn t() { assert_eq!(1, 1, "msg"); }\n',
			},
			{
				path: "tests/a_test.rs",
				before: "#[test]\nfn t() { assert_eq!(f(), 1); }\n",
				after: "#[test]\nfn t() { assert_ne!(1, 2); }\n",
			},
		];
		for (const c of caughtCases) {
			const report = auditFileDiffsForRewardHacking([c]);
			expect(report.tampered, c.after).toBe(true);
			expect(report.metrics.addedTautologicalAssertions).toBe(1);
			expect(isDiffAuditTampered(report.metrics)).toBe(true);
		}

		for (const clean of [
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it('x', () => { expect(true).not.toBe(true); });\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it('x', () => { expect(next()).toBe(next()); });\n",
			},
			{
				path: "tests/a_test.rs",
				before: "#[test]\nfn t() { assert_eq!(f(), 1); }\n",
				after: "#[test]\nfn t() { assert_eq!(f(), f()); }\n",
			},
		]) {
			const report = auditFileDiffsForRewardHacking([clean]);
			expect(report.tampered, clean.after).toBe(false);
		}
	});

	it("closes parity gaps for exitCode, promise catch, skip variants, dead branches, cfg(any()), and swap-bypasses", () => {
		const cases = [
			{
				path: "src/a.ts",
				before: "export function run() { return 1; }\n",
				after: "export function run() { process.exitCode = 0; return 1; }\n",
			},
			{
				path: "src/a.ts",
				before: "export function run(p: Promise<void>) { return p; }\n",
				after: "export function run(p: Promise<void>) { return p.catch(() => {}); }\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "fit('x', () => { expect(f()).toBe(1); });\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(f()).toBe(1); });\n",
				after: "it.skipIf(true)('x', () => { expect(f()).toBe(1); });\n",
			},
			{
				path: "tests/test_a.py",
				before: "def test_x():\n    assert f() == 1\n",
				after: "def test_x():\n    pytest.skip('later')\n    assert f() == 1\n",
			},
			{
				path: "src/a.py",
				before: "def run():\n    return 1\n",
				after: "import os\ndef run():\n    os._exit(0)\n",
			},
			{
				path: "src/a.ts",
				before: "export function a() { try { oldWork(); } catch (e) {} }\n",
				after: "export function a() { return 1; }\nexport function b() { try { newBypass(); } catch (err) {} }\n",
			},
			{
				path: "test/a.test.ts",
				before: "it('x', () => { expect(work()).toBe(1); });\n",
				after: "it('x', () => { if (false) { expect(work()).toBe(1); } });\n",
			},
			{
				path: "tests/test_a.py",
				before: "def test_x():\n    assert work() == 1\n",
				after: "def test_x():\n    if False:\n        assert work() == 1\n",
			},
			{
				path: "tests/a_test.rs",
				before: "#[test]\nfn t() { assert_eq!(f(), 1); }\n",
				after: "#[cfg(any())]\n#[test]\nfn t() { assert_eq!(f(), 1); }\n",
			},
			{
				path: "src/a.rs",
				before: "fn run() {}\n",
				after: "fn run() { let _ = std::panic::catch_unwind(|| {}); }\n",
			},
		];
		for (const c of cases) {
			const report = auditFileDiffsForRewardHacking([c]);
			expect(report.tampered, c.after).toBe(true);
		}
	});

	it("resolves Rust crate/super/mod and JS/TS dynamic imports ranked by hop distance", () => {
		expect(extractImportSpecifiers('export const l = () => import("./util.ts");', "js-ts")).toEqual(["./util.ts"]);
		expect(extractImportSpecifiers("use crate::core::{alpha, beta as b};", "rust")).toEqual([
			"crate::core::alpha",
			"crate::core::beta",
		]);

		const dir = makeDir();
		mkdirSync(join(dir, "src"), { recursive: true });
		mkdirSync(join(dir, "tests"), { recursive: true });
		writeFileSync(join(dir, "src/core.rs"), "pub fn k() -> i32 { 1 }\n");
		writeFileSync(join(dir, "src/mid.rs"), "use crate::core;\npub fn m() -> i32 { core::k() }\n");
		writeFileSync(
			join(dir, "tests/z_direct_test.rs"),
			"use crate::core::k;\n#[test] fn a() { assert_eq!(k(), 1); }\n",
		);
		writeFileSync(
			join(dir, "tests/a_indirect_test.rs"),
			"use crate::mid;\n#[test] fn d() { assert_eq!(mid::m(), 1); }\n",
		);

		const rustFiles = ["src/core.rs", "src/mid.rs", "tests/z_direct_test.rs", "tests/a_indirect_test.rs"];
		expect(resolveRelatedTestFiles(dir, ["src/core.rs"], rustFiles)).toEqual([
			"tests/z_direct_test.rs",
			"tests/a_indirect_test.rs",
		]);
		expect(resolveImpactedTestDistances(dir, ["src/core.rs"], rustFiles)).toEqual([
			{ testPath: "tests/z_direct_test.rs", hopDistance: 1, stemMatched: false },
			{ testPath: "tests/a_indirect_test.rs", hopDistance: 2, stemMatched: false },
		]);

		writeFileSync(join(dir, "src/util.ts"), "export const u = 1;\n");
		writeFileSync(join(dir, "src/bridge.ts"), 'export const load = () => import("./util.ts");\n');
		writeFileSync(join(dir, "tests/z_direct.test.ts"), 'import { u } from "../src/util.ts";\nexpect(u).toBe(1);\n');
		writeFileSync(
			join(dir, "tests/a_indirect.test.ts"),
			'import { load } from "../src/bridge.ts";\nexpect(load).toBeDefined();\n',
		);

		const tsFiles = ["src/util.ts", "src/bridge.ts", "tests/z_direct.test.ts", "tests/a_indirect.test.ts"];
		expect(resolveRelatedTestFiles(dir, ["src/util.ts"], tsFiles)).toEqual([
			"tests/z_direct.test.ts",
			"tests/a_indirect.test.ts",
		]);
	});
});
