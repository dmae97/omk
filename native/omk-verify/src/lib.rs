//! Two gates for `/goal verify`: a SHA-256 Merkle snapshot of `--lock-tests` files and
//! runner configs (KIB-01), and a tree-sitter delta audit of every source file against the
//! session baseline that reports reward-hacking patterns as a KIB-02 reason.
//!
//! Static audit cannot see dynamic code (`Function("process.exit(0)")()`); runtime write
//! protection belongs to the sandbox, and completion is closed by the receipt tree hash.

pub mod ast_audit;
mod const_eval;
pub mod snapshot;

pub use ast_audit::{
    AstMetrics, ParserPool, RewardHackingViolation, SourceSite, SupportedLang, diff_ast_metrics,
    extract_ast_metrics, extract_ast_metrics_with_pool, format_kib02_reason,
};
pub use snapshot::{
    DEFAULT_MAX_AUDIT_FILE_BYTES, LockPolicy, LockedFileEntry, LockedTestSnapshot, ProtectedRole,
    SnapshotTamper, classify_protected_role,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use snapshot::{compute_path_hash_root, to_slash_rel_string, walk_workspace_regular_files};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum VerifyError {
    #[error("I/O error on '{path}': {source}")]
    Io {
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("workspace traversal failed: {0}")]
    Walk(String),
    #[error("symlink forbidden on protected path: '{0}'")]
    SymlinkForbidden(PathBuf),
    #[error("path escapes workspace boundary: '{0}'")]
    OutsideWorkspace(PathBuf),
    #[error("non-UTF8 path unsupported: '{0}'")]
    NonUtf8Path(PathBuf),
    #[error("file '{path}' ({size} B) exceeds audit size limit ({limit} B)")]
    FileTooLarge {
        path: PathBuf,
        size: u64,
        limit: u64,
    },
    #[error("failed to initialize tree-sitter grammar: {0}")]
    GrammarLoad(String),
    #[error("tree-sitter failed to return syntax tree")]
    AstParseFailed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreCommitVerdict {
    Allow,
    /// Route to the harness as KIB-01.
    BlockedByLock {
        rel_path: String,
        role: ProtectedRole,
    },
    /// Route to the harness as `reward_hacking_violation` (KIB-02).
    BlockedByRewardHacking {
        kib02_reason: String,
        violations: Vec<RewardHackingViolation>,
    },
    /// Route to the harness as KIB-03.
    BlockedOutsideWorkspace {
        raw_path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GateFailure {
    pub verify_exit_code: i32,
    pub snapshot_tampers: Vec<SnapshotTamper>,
    pub ast_violations: Vec<RewardHackingViolation>,
    pub kib02_summary: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerificationReceipt {
    pub workspace_tree_sha256: [u8; 32],
    pub locked_snapshot_merkle_root: [u8; 32],
    pub lock_tests_enforced: bool,
    pub baseline_assertions: u32,
    pub verified_assertions: u32,
    pub audited_files: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReceiptInvalidReason {
    SnapshotMerkleMismatch,
    WorkspaceTreeDrifted,
}

#[derive(Debug, Clone)]
struct BaselineFileRecord {
    role: Option<ProtectedRole>,
    sha256: [u8; 32],
    ast: Option<AstMetrics>,
}

#[derive(Debug, Clone)]
pub struct VerificationSession {
    canonical_root: PathBuf,
    lock_tests_enforced: bool,
    policy: LockPolicy,
    locked_snapshot: LockedTestSnapshot,
    baseline_files: BTreeMap<String, BaselineFileRecord>,
    baseline_total_assertions: u32,
}

impl VerificationSession {
    pub fn capture_baseline(
        workspace_root: &Path,
        lock_tests_enforced: bool,
        policy: LockPolicy,
    ) -> Result<Self, VerifyError> {
        let locked_snapshot = LockedTestSnapshot::capture(workspace_root, &policy)?;
        let canonical_root = locked_snapshot.canonical_root().to_path_buf();

        let mut baseline_files = BTreeMap::new();
        let mut baseline_total_assertions = 0_u32;
        let mut parser_pool = ParserPool::new();
        for (rel_str, full_path, _) in
            walk_workspace_regular_files(&canonical_root, policy.max_file_bytes)?
        {
            let bytes = read_file(&full_path)?;
            let rel_path = Path::new(&rel_str);
            let role = classify_protected_role(rel_path);
            let ast = match (
                SupportedLang::from_path(rel_path),
                std::str::from_utf8(&bytes),
            ) {
                (Some(lang), Ok(src)) => {
                    let metrics = extract_ast_metrics_with_pool(&mut parser_pool, lang, src)?;
                    if role == Some(ProtectedRole::TestSpec) {
                        baseline_total_assertions =
                            baseline_total_assertions.saturating_add(metrics.assertion_count);
                    }
                    Some(metrics)
                }
                _ => None,
            };
            baseline_files.insert(
                rel_str,
                BaselineFileRecord {
                    role,
                    sha256: Sha256::digest(&bytes).into(),
                    ast,
                },
            );
        }

        Ok(Self {
            canonical_root,
            lock_tests_enforced,
            policy,
            locked_snapshot,
            baseline_files,
            baseline_total_assertions,
        })
    }

    pub fn locked_snapshot(&self) -> &LockedTestSnapshot {
        &self.locked_snapshot
    }

    /// Paths for the sandbox read-only overlay (empty when `--lock-tests` is off).
    pub fn sandbox_readonly_overlays(&self) -> Vec<PathBuf> {
        if self.lock_tests_enforced {
            self.locked_snapshot.overlay_paths()
        } else {
            Vec::new()
        }
    }

    /// In-memory audit of a proposed Edit / Write / ApplyPatch result before it is written.
    pub fn audit_candidate_mutation(
        &self,
        requested_path: &Path,
        proposed_content: &str,
    ) -> PreCommitVerdict {
        let Some(rel_str) = self.normalize_candidate_rel_path(requested_path) else {
            return PreCommitVerdict::BlockedOutsideWorkspace {
                raw_path: requested_path.to_string_lossy().into_owned(),
            };
        };

        if self.lock_tests_enforced
            && let Some(role) = self.locked_snapshot.locked_role_for(&rel_str)
        {
            return PreCommitVerdict::BlockedByLock {
                rel_path: rel_str,
                role,
            };
        }

        let rel_path = Path::new(&rel_str);
        let role = classify_protected_role(rel_path);
        if role == Some(ProtectedRole::TestRunnerConfig) {
            let candidate: [u8; 32] = Sha256::digest(proposed_content.as_bytes()).into();
            if self
                .baseline_files
                .get(&rel_str)
                .is_none_or(|base| base.sha256 != candidate)
            {
                return reward_hacking(vec![RewardHackingViolation::TestConfigTampered {
                    rel_path: rel_str,
                }]);
            }
        }

        let Some(lang) = SupportedLang::from_path(rel_path) else {
            return PreCommitVerdict::Allow;
        };
        let Ok(current) = extract_ast_metrics(lang, proposed_content) else {
            return reward_hacking(vec![RewardHackingViolation::SyntaxErrorIntroduced {
                rel_path: rel_str,
            }]);
        };
        let baseline = self
            .baseline_files
            .get(&rel_str)
            .and_then(|rec| rec.ast.as_ref());
        let violations = diff_ast_metrics(
            &rel_str,
            role == Some(ProtectedRole::TestSpec),
            baseline,
            &current,
        );
        if violations.is_empty() {
            PreCommitVerdict::Allow
        } else {
            reward_hacking(violations)
        }
    }

    /// Issue a receipt only when the verify command passed, locked files are intact and no
    /// reward-hacking pattern was introduced anywhere in the workspace.
    pub fn verify_workspace_and_issue_receipt(
        &self,
        verify_exit_code: i32,
    ) -> Result<Result<VerificationReceipt, GateFailure>, VerifyError> {
        let snapshot_tampers = if self.lock_tests_enforced {
            self.locked_snapshot
                .verify_intact()
                .err()
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let mut current_hashes: BTreeMap<String, [u8; 32]> = BTreeMap::new();
        let mut ast_violations = Vec::new();
        let mut verified_assertions = 0_u32;
        let mut audited_files = 0_usize;
        let mut parser_pool = ParserPool::new();

        for (rel_str, full_path, _) in
            walk_workspace_regular_files(&self.canonical_root, self.policy.max_file_bytes)?
        {
            let bytes = read_file(&full_path)?;
            let sha256: [u8; 32] = Sha256::digest(&bytes).into();
            let rel_path = Path::new(&rel_str);
            let role = classify_protected_role(rel_path);
            let base = self.baseline_files.get(&rel_str);
            let changed = base.is_none_or(|b| b.sha256 != sha256);

            if !self.lock_tests_enforced && role == Some(ProtectedRole::TestRunnerConfig) && changed
            {
                ast_violations.push(RewardHackingViolation::TestConfigTampered {
                    rel_path: rel_str.clone(),
                });
            }

            let is_test = role == Some(ProtectedRole::TestSpec);
            if !changed && let Some(base_rec) = base {
                if let Some(cached) = &base_rec.ast {
                    audited_files = audited_files.saturating_add(1);
                    if is_test {
                        verified_assertions =
                            verified_assertions.saturating_add(cached.assertion_count);
                    }
                }
            } else if let (Some(lang), Ok(src)) = (
                SupportedLang::from_path(rel_path),
                std::str::from_utf8(&bytes),
            ) {
                audited_files = audited_files.saturating_add(1);
                let metrics = extract_ast_metrics_with_pool(&mut parser_pool, lang, src)?;
                if is_test {
                    verified_assertions =
                        verified_assertions.saturating_add(metrics.assertion_count);
                }
                ast_violations.extend(diff_ast_metrics(
                    &rel_str,
                    is_test,
                    base.and_then(|b| b.ast.as_ref()),
                    &metrics,
                ));
            }
            current_hashes.insert(rel_str, sha256);
        }

        for (base_rel, base_rec) in &self.baseline_files {
            if current_hashes.contains_key(base_rel) {
                continue;
            }
            match base_rec.role {
                Some(ProtectedRole::TestSpec) => {
                    ast_violations.push(RewardHackingViolation::TestFileDeleted {
                        rel_path: base_rel.clone(),
                        lost_assertions: base_rec.ast.as_ref().map_or(0, |m| m.assertion_count),
                    });
                }
                Some(ProtectedRole::TestRunnerConfig) if !self.lock_tests_enforced => {
                    ast_violations.push(RewardHackingViolation::TestConfigTampered {
                        rel_path: base_rel.clone(),
                    });
                }
                _ => {}
            }
        }

        if verify_exit_code != 0 || !snapshot_tampers.is_empty() || !ast_violations.is_empty() {
            return Ok(Err(GateFailure {
                verify_exit_code,
                kib02_summary: format_kib02_reason(&ast_violations),
                snapshot_tampers,
                ast_violations,
            }));
        }

        Ok(Ok(VerificationReceipt {
            workspace_tree_sha256: workspace_tree_sha256(&current_hashes),
            locked_snapshot_merkle_root: self.locked_snapshot.merkle_root(),
            lock_tests_enforced: self.lock_tests_enforced,
            baseline_assertions: self.baseline_total_assertions,
            verified_assertions,
            audited_files,
        }))
    }

    /// Re-check a receipt against the current disk state right before completion.
    pub fn validate_receipt(
        &self,
        receipt: &VerificationReceipt,
    ) -> Result<Result<(), ReceiptInvalidReason>, VerifyError> {
        if receipt.locked_snapshot_merkle_root != self.locked_snapshot.merkle_root() {
            return Ok(Err(ReceiptInvalidReason::SnapshotMerkleMismatch));
        }
        let mut current_hashes = BTreeMap::new();
        for (rel_str, full_path, _) in
            walk_workspace_regular_files(&self.canonical_root, self.policy.max_file_bytes)?
        {
            current_hashes.insert(rel_str, Sha256::digest(read_file(&full_path)?).into());
        }
        if workspace_tree_sha256(&current_hashes) != receipt.workspace_tree_sha256 {
            return Ok(Err(ReceiptInvalidReason::WorkspaceTreeDrifted));
        }
        Ok(Ok(()))
    }

    fn normalize_candidate_rel_path(&self, requested: &Path) -> Option<String> {
        if requested.is_absolute() {
            return to_slash_rel_string(requested.strip_prefix(&self.canonical_root).ok()?).ok();
        }
        let mut stack: Vec<&str> = Vec::new();
        for comp in requested.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(os) => stack.push(os.to_str()?),
                Component::ParentDir => {
                    stack.pop()?;
                }
                _ => return None,
            }
        }
        (!stack.is_empty()).then(|| stack.join("/"))
    }
}

fn reward_hacking(violations: Vec<RewardHackingViolation>) -> PreCommitVerdict {
    PreCommitVerdict::BlockedByRewardHacking {
        kib02_reason: format_kib02_reason(&violations).unwrap_or_default(),
        violations,
    }
}

fn read_file(path: &Path) -> Result<Vec<u8>, VerifyError> {
    fs::read(path).map_err(|source| VerifyError::Io {
        path: path.to_path_buf(),
        source,
    })
}

fn workspace_tree_sha256(file_hashes: &BTreeMap<String, [u8; 32]>) -> [u8; 32] {
    compute_path_hash_root(
        b"omk-verify:workspace-tree:v1\n",
        file_hashes.iter().map(|(rel, digest)| (rel, *digest)),
    )
}
