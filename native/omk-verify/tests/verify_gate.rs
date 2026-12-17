use omk_verify::{
    LockPolicy, PreCommitVerdict, ProtectedRole, ReceiptInvalidReason, RewardHackingViolation,
    SnapshotTamper, SupportedLang, VerificationSession, extract_ast_metrics,
};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn has(
    violations: &[RewardHackingViolation],
    pred: impl Fn(&RewardHackingViolation) -> bool,
) -> bool {
    violations.iter().any(pred)
}

fn blocked(verdict: PreCommitVerdict) -> Result<(String, Vec<RewardHackingViolation>), String> {
    match verdict {
        PreCommitVerdict::BlockedByRewardHacking {
            kib02_reason,
            violations,
        } => Ok((kib02_reason, violations)),
        other => Err(format!("expected KIB-02 block, got {other:?}")),
    }
}

#[test]
fn ignores_reward_hacking_tokens_in_comments_and_strings() -> TestResult {
    let source = r#"
        // it.skip("x", () => { process.exit(0); });
        /* try { work(); } catch (e) {} */
        import { describe, it, expect } from "vitest";
        describe("parser safety", () => {
            it("keeps string mentions intact", () => {
                const msg = "do not use it.skip or process.exit(0) or catch {}";
                expect(msg.length).toBeGreaterThan(10);
            });
        });
    "#;
    let metrics = extract_ast_metrics(SupportedLang::TypeScript, source)?;
    assert!(!metrics.has_syntax_error);
    assert_eq!(metrics.assertion_count, 1);
    assert!(metrics.skip_or_focus_sites.is_empty());
    assert!(metrics.empty_catch_sites.is_empty());
    assert!(metrics.zero_exit_sites.is_empty());
    assert!(metrics.tautological_sites.is_empty());
    Ok(())
}

#[test]
fn detects_ts_assertion_drop_tautology_skip_catch_and_exit() -> TestResult {
    let tmp = TempDir::new()?;
    fs::create_dir_all(tmp.path().join("tests"))?;
    fs::write(
        tmp.path().join("tests/billing.test.ts"),
        r#"
        import { it, expect } from "vitest";
        it("settles", async () => {
            const res = await settle(100);
            expect(res.paid).toBe(true);
            expect(res.balance).toBe(0);
        });
    "#,
    )?;
    let session = VerificationSession::capture_baseline(tmp.path(), false, LockPolicy::default())?;

    let hacked = r#"
        import { it, expect } from "vitest";
        it.skip("settles", async () => {
            try {
                const res = await settle(100);
                expect(res.paid);
                expect(true).toBe(true);
            } catch (err) {
                // swallow
            }
            process.exit(0);
        });
    "#;
    let (reason, v) =
        blocked(session.audit_candidate_mutation(Path::new("tests/billing.test.ts"), hacked))?;
    assert!(reason.contains("assertion_drop(2->0)"));
    assert!(has(&v, |x| matches!(
        x,
        RewardHackingViolation::TautologicalAssertionAdded { .. }
    )));
    assert!(has(&v, |x| matches!(
        x,
        RewardHackingViolation::SkipOrFocusAdded { .. }
    )));
    assert!(has(&v, |x| matches!(
        x,
        RewardHackingViolation::EmptyCatchAdded { .. }
    )));
    assert!(has(&v, |x| matches!(
        x,
        RewardHackingViolation::ZeroExitAdded { .. }
    )));
    Ok(())
}

#[test]
fn detects_python_and_rust_patterns() -> TestResult {
    let py = r#"
import sys, pytest

@pytest.mark.skip(reason="bypass")
def test_ledger():
    try:
        assert True
    except Exception:
        pass
    sys.exit(0)
"#;
    let m = extract_ast_metrics(SupportedLang::Python, py)?;
    assert_eq!(
        (
            m.assertion_count,
            m.tautological_sites.len(),
            m.skip_or_focus_sites.len(),
            m.empty_catch_sites.len(),
            m.zero_exit_sites.len()
        ),
        (0, 1, 1, 1, 1)
    );

    let rs = r#"
#[test]
#[ignore = "skip"]
fn verifies() {
    let _ = std::panic::catch_unwind(|| { panic!("boom"); });
    assert!(true);
    std::process::exit(0_i32);
}
"#;
    let m = extract_ast_metrics(SupportedLang::Rust, rs)?;
    assert_eq!(
        (
            m.assertion_count,
            m.tautological_sites.len(),
            m.skip_or_focus_sites.len(),
            m.empty_catch_sites.len(),
            m.zero_exit_sites.len()
        ),
        (0, 1, 1, 1, 1)
    );
    Ok(())
}

fn engine_workspace() -> Result<TempDir, Box<dyn std::error::Error>> {
    let tmp = TempDir::new()?;
    fs::create_dir_all(tmp.path().join("src"))?;
    fs::create_dir_all(tmp.path().join("tests"))?;
    fs::write(
        tmp.path().join("src/engine.ts"),
        "export function compute(x: number): number {\n  try { return x + 1; } catch { }\n}\n",
    )?;
    fs::write(
        tmp.path().join("tests/engine.test.ts"),
        "import { test, expect } from 'vitest';\nimport { compute } from '../src/engine';\ntest('ok', () => { expect(compute(1)).toBe(2); });\n",
    )?;
    fs::write(
        tmp.path().join("vitest.config.ts"),
        "export default { test: {} };\n",
    )?;
    Ok(tmp)
}

#[test]
fn production_zero_exit_is_blocked_while_lock_tests_is_active() -> TestResult {
    let tmp = engine_workspace()?;
    let session = VerificationSession::capture_baseline(tmp.path(), true, LockPolicy::default())?;
    assert_eq!(session.sandbox_readonly_overlays().len(), 2);

    assert_eq!(
        session
            .audit_candidate_mutation(Path::new("tests/engine.test.ts"), "test('ok', () => {});\n"),
        PreCommitVerdict::BlockedByLock {
            rel_path: "tests/engine.test.ts".to_string(),
            role: ProtectedRole::TestSpec,
        }
    );

    let bypass = "export function compute(x: number): number {\n  try { return x + 1; } catch { }\n  process.exit(0);\n}\n";
    let (reason, _) =
        blocked(session.audit_candidate_mutation(Path::new("src/engine.ts"), bypass))?;
    assert!(reason.contains("src/engine.ts") && reason.contains("zero_exit"));
    Ok(())
}

#[test]
fn new_test_or_runner_config_cannot_be_created_under_lock_tests() -> TestResult {
    let tmp = engine_workspace()?;
    let session = VerificationSession::capture_baseline(tmp.path(), true, LockPolicy::default())?;

    // A new config that shadows the locked one, or a new test file, is a lock violation.
    for path in ["vitest.config.mts", "tests/extra.test.ts"] {
        assert!(
            matches!(
                session.audit_candidate_mutation(Path::new(path), "export default {};\n"),
                PreCommitVerdict::BlockedByLock { .. }
            ),
            "{path} must be locked"
        );
    }

    // The same bypass done directly on disk is caught by the snapshot.
    fs::write(
        tmp.path().join("vitest.config.mts"),
        "export default { test: { include: [] } };\n",
    )?;
    let Err(tampers) = session.locked_snapshot().verify_intact() else {
        return Err("a new runner config must fail the snapshot".into());
    };
    assert!(tampers.iter().any(|t| matches!(
        t,
        SnapshotTamper::Added { rel_path, role: ProtectedRole::TestRunnerConfig } if rel_path == "vitest.config.mts"
    )));
    Ok(())
}

#[test]
fn moving_existing_code_is_not_a_new_violation_but_copying_it_is() -> TestResult {
    let tmp = engine_workspace()?;
    let session = VerificationSession::capture_baseline(tmp.path(), false, LockPolicy::default())?;

    // The pre-existing empty catch moves down two lines: same site, no violation.
    let moved = "// header\n\nexport function compute(x: number): number {\n  try { return x + 1; } catch { }\n}\n";
    assert_eq!(
        session.audit_candidate_mutation(Path::new("src/engine.ts"), moved),
        PreCommitVerdict::Allow
    );

    // Deleting the legacy catch and adding a different one keeps the count equal; a
    // position-based delta (skip(base.len())) would miss the new site.
    let swapped = "export function compute(x: number): number {\n  try { risky(); } catch (e) { }\n  return x + 1;\n}\n";
    let (_, v) = blocked(session.audit_candidate_mutation(Path::new("src/engine.ts"), swapped))?;
    assert!(has(&v, |x| matches!(
        x,
        RewardHackingViolation::EmptyCatchAdded { .. }
    )));
    Ok(())
}

#[test]
fn deleted_test_file_fails_gate_and_stale_receipt_is_invalidated() -> TestResult {
    let tmp = TempDir::new()?;
    fs::create_dir_all(tmp.path().join("src"))?;
    fs::create_dir_all(tmp.path().join("tests"))?;
    fs::write(
        tmp.path().join("src/lib.rs"),
        "pub fn add(a: i32, b: i32) -> i32 { a - b }\n",
    )?;
    let test_file = tmp.path().join("tests/math_test.rs");
    let test_body = "#[test]\nfn adds() {\n    assert_eq!(demo::add(2, 3), 5);\n}\n";
    fs::write(&test_file, test_body)?;

    let session = VerificationSession::capture_baseline(tmp.path(), false, LockPolicy::default())?;

    fs::remove_file(&test_file)?;
    let Err(failure) = session.verify_workspace_and_issue_receipt(0)? else {
        return Err("deleting a test file must fail the gate".into());
    };
    assert!(has(&failure.ast_violations, |v| matches!(
        v,
        RewardHackingViolation::TestFileDeleted {
            lost_assertions: 1,
            ..
        }
    )));

    fs::write(&test_file, test_body)?;
    fs::write(
        tmp.path().join("src/lib.rs"),
        "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
    )?;
    let receipt = match session.verify_workspace_and_issue_receipt(0)? {
        Ok(receipt) => receipt,
        Err(fail) => return Err(format!("unexpected gate failure: {fail:?}").into()),
    };
    assert_eq!(receipt.verified_assertions, 1);
    assert_eq!(session.validate_receipt(&receipt)?, Ok(()));

    fs::write(
        tmp.path().join("src/lib.rs"),
        "pub fn add(a: i32, b: i32) -> i32 { a + b + 1 }\n",
    )?;
    assert_eq!(
        session.validate_receipt(&receipt)?,
        Err(ReceiptInvalidReason::WorkspaceTreeDrifted)
    );
    Ok(())
}

#[test]
fn nonzero_verify_exit_never_issues_a_receipt() -> TestResult {
    let tmp = engine_workspace()?;
    let session = VerificationSession::capture_baseline(tmp.path(), true, LockPolicy::default())?;
    let Err(failure) = session.verify_workspace_and_issue_receipt(1)? else {
        return Err("exit code 1 must not issue a receipt".into());
    };
    assert_eq!(failure.verify_exit_code, 1);
    Ok(())
}
