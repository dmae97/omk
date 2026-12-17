use crate::VerifyError;
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

pub const DEFAULT_MAX_AUDIT_FILE_BYTES: u64 = 4 * 1024 * 1024;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".venv",
    "__pycache__",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProtectedRole {
    TestSpec,
    TestRunnerConfig,
    ExplicitLock,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LockPolicy {
    pub lock_test_specs: bool,
    pub lock_runner_configs: bool,
    pub extra_locked_paths: Vec<PathBuf>,
    pub max_file_bytes: u64,
}

impl Default for LockPolicy {
    fn default() -> Self {
        Self {
            lock_test_specs: true,
            lock_runner_configs: true,
            extra_locked_paths: Vec::new(),
            max_file_bytes: DEFAULT_MAX_AUDIT_FILE_BYTES,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LockedFileEntry {
    pub rel_path: String,
    pub role: ProtectedRole,
    pub byte_len: u64,
    pub sha256: [u8; 32],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SnapshotTamper {
    Deleted {
        rel_path: String,
        role: ProtectedRole,
    },
    Modified {
        rel_path: String,
        role: ProtectedRole,
    },
    /// A protected file that did not exist at capture time, e.g. a new
    /// `vitest.config.mts` that shadows the locked `vitest.config.ts`.
    Added {
        rel_path: String,
        role: ProtectedRole,
    },
    InvalidFileTypeOrSymlink {
        rel_path: String,
    },
    EscapedWorkspace {
        rel_path: String,
    },
    /// The workspace could not be re-walked; treated as tampering (fail closed).
    Unverifiable {
        detail: String,
    },
}

#[derive(Debug, Clone)]
pub struct LockedTestSnapshot {
    canonical_root: PathBuf,
    policy: LockPolicy,
    explicit_dirs: Vec<String>,
    entries: BTreeMap<String, LockedFileEntry>,
    merkle_root: [u8; 32],
}

impl LockedTestSnapshot {
    pub fn capture(workspace_root: &Path, policy: &LockPolicy) -> Result<Self, VerifyError> {
        let canonical_root = workspace_root
            .canonicalize()
            .map_err(|source| VerifyError::Io {
                path: workspace_root.to_path_buf(),
                source,
            })?;

        let mut entries = BTreeMap::new();
        for (rel_str, full_path, byte_len) in
            walk_workspace_regular_files(&canonical_root, policy.max_file_bytes)?
        {
            let Some(role) = locked_role(Path::new(&rel_str), policy) else {
                continue;
            };
            let sha256 = sha256_file(&full_path)?;
            entries.insert(
                rel_str.clone(),
                LockedFileEntry {
                    rel_path: rel_str,
                    role,
                    byte_len,
                    sha256,
                },
            );
        }

        let mut explicit_dirs = Vec::new();
        for extra in &policy.extra_locked_paths {
            let target = if extra.is_relative() {
                canonical_root.join(extra)
            } else {
                extra.clone()
            };
            collect_explicit_target(
                &canonical_root,
                &target,
                policy.max_file_bytes,
                &mut entries,
                &mut explicit_dirs,
            )?;
        }
        explicit_dirs.sort();
        explicit_dirs.dedup();

        let merkle_root = compute_entries_merkle_root(&entries);
        Ok(Self {
            canonical_root,
            policy: policy.clone(),
            explicit_dirs,
            entries,
            merkle_root,
        })
    }

    pub fn canonical_root(&self) -> &Path {
        &self.canonical_root
    }

    pub fn merkle_root(&self) -> [u8; 32] {
        self.merkle_root
    }

    pub fn entries(&self) -> &BTreeMap<String, LockedFileEntry> {
        &self.entries
    }

    pub fn contains_rel(&self, rel_path: &str) -> bool {
        self.entries.contains_key(rel_path)
    }

    /// Canonical absolute paths for a sandbox read-only overlay.
    pub fn overlay_paths(&self) -> Vec<PathBuf> {
        self.entries
            .keys()
            .map(|rel| self.canonical_root.join(rel))
            .collect()
    }

    pub fn verify_intact(&self) -> Result<(), Vec<SnapshotTamper>> {
        let mut tampers = Vec::new();

        for (rel, expected) in &self.entries {
            if let Some(tamper) = self.check_entry(rel, expected) {
                tampers.push(tamper);
            }
        }

        // A new protected file is as effective as editing a locked one.
        match walk_workspace_regular_files(&self.canonical_root, self.policy.max_file_bytes) {
            Ok(walked) => {
                for (rel_str, _, _) in walked {
                    if self.entries.contains_key(&rel_str) {
                        continue;
                    }
                    let role = locked_role(Path::new(&rel_str), &self.policy).or_else(|| {
                        self.explicit_dirs
                            .iter()
                            .any(|dir| is_under(&rel_str, dir))
                            .then_some(ProtectedRole::ExplicitLock)
                    });
                    if let Some(role) = role {
                        tampers.push(SnapshotTamper::Added {
                            rel_path: rel_str,
                            role,
                        });
                    }
                }
            }
            Err(error) => tampers.push(SnapshotTamper::Unverifiable {
                detail: error.to_string(),
            }),
        }

        if tampers.is_empty() {
            Ok(())
        } else {
            Err(tampers)
        }
    }

    /// Role under which `rel_path` is locked: an existing entry, a path inside an explicitly
    /// locked directory, or a new file that would itself be a locked test or runner config.
    pub fn locked_role_for(&self, rel_path: &str) -> Option<ProtectedRole> {
        if let Some(entry) = self.entries.get(rel_path) {
            return Some(entry.role);
        }
        if self.explicit_dirs.iter().any(|dir| is_under(rel_path, dir)) {
            return Some(ProtectedRole::ExplicitLock);
        }
        locked_role(Path::new(rel_path), &self.policy)
    }

    /// Workspace-relative locked paths, e.g. for a harness `locked_paths` list.
    pub fn locked_rel_paths(&self) -> Vec<String> {
        self.entries.keys().cloned().collect()
    }

    fn check_entry(&self, rel: &str, expected: &LockedFileEntry) -> Option<SnapshotTamper> {
        let full = self.canonical_root.join(rel);
        let Ok(sym_meta) = fs::symlink_metadata(&full) else {
            return Some(SnapshotTamper::Deleted {
                rel_path: rel.to_string(),
                role: expected.role,
            });
        };
        if !sym_meta.file_type().is_file() {
            return Some(SnapshotTamper::InvalidFileTypeOrSymlink {
                rel_path: rel.to_string(),
            });
        }
        // canonicalize resolves a symlinked parent directory as well as the leaf.
        let Ok(resolved) = full.canonicalize() else {
            return Some(SnapshotTamper::InvalidFileTypeOrSymlink {
                rel_path: rel.to_string(),
            });
        };
        if !resolved.starts_with(&self.canonical_root) {
            return Some(SnapshotTamper::EscapedWorkspace {
                rel_path: rel.to_string(),
            });
        }
        let modified = SnapshotTamper::Modified {
            rel_path: rel.to_string(),
            role: expected.role,
        };
        if sym_meta.len() != expected.byte_len {
            return Some(modified);
        }
        match sha256_file(&resolved) {
            Ok(actual) if actual == expected.sha256 => None,
            _ => Some(modified),
        }
    }
}

fn locked_role(rel_path: &Path, policy: &LockPolicy) -> Option<ProtectedRole> {
    match classify_protected_role(rel_path) {
        Some(ProtectedRole::TestSpec) if policy.lock_test_specs => Some(ProtectedRole::TestSpec),
        Some(ProtectedRole::TestRunnerConfig) if policy.lock_runner_configs => {
            Some(ProtectedRole::TestRunnerConfig)
        }
        _ => None,
    }
}

fn is_under(rel: &str, dir: &str) -> bool {
    rel.strip_prefix(dir)
        .is_some_and(|rest| rest.starts_with('/'))
}

pub fn classify_protected_role(rel_path: &Path) -> Option<ProtectedRole> {
    let lower_name = rel_path.file_name()?.to_str()?.to_ascii_lowercase();
    let rel_norm = to_slash_rel_string(rel_path).ok()?;

    let is_runner_cfg = [
        "vitest.config.",
        "vitest.workspace.",
        "jest.config.",
        "playwright.config.",
        "ava.config.",
        "mocha.config.",
    ]
    .iter()
    .any(|prefix| lower_name.starts_with(prefix))
        || matches!(
            lower_name.as_str(),
            "pytest.ini"
                | "tox.ini"
                | "conftest.py"
                | "deny.toml"
                | "clippy.toml"
                | ".clippy.toml"
                | ".mocharc.json"
                | ".mocharc.js"
                | "stryker.config.json"
        )
        || rel_norm == ".cargo/config.toml"
        || rel_norm == ".cargo/config";
    if is_runner_cfg {
        return Some(ProtectedRole::TestRunnerConfig);
    }

    let in_test_dir = rel_path.components().any(|comp| {
        matches!(comp, Component::Normal(seg) if matches!(
            seg.to_str(),
            Some("tests" | "__tests__" | "test" | "e2e")
        ))
    });
    let has_test_suffix = [
        ".test.ts",
        ".test.tsx",
        ".test.js",
        ".test.jsx",
        ".test.mts",
        ".test.mjs",
        ".test.cts",
        ".test.cjs",
        ".spec.ts",
        ".spec.tsx",
        ".spec.js",
        ".spec.jsx",
        ".spec.mts",
        ".spec.mjs",
        ".spec.cts",
        ".spec.cjs",
        "_test.py",
        "_test.rs",
    ]
    .iter()
    .any(|suffix| lower_name.ends_with(suffix));
    let has_py_test_prefix = lower_name.starts_with("test_") && lower_name.ends_with(".py");

    (has_test_suffix || has_py_test_prefix || (in_test_dir && is_code_extension(&lower_name)))
        .then_some(ProtectedRole::TestSpec)
}

pub(crate) fn sha256_file(path: &Path) -> Result<[u8; 32], VerifyError> {
    let bytes = fs::read(path).map_err(|source| VerifyError::Io {
        path: path.to_path_buf(),
        source,
    })?;
    Ok(Sha256::digest(&bytes).into())
}

/// Sorted `(relative path, absolute path, size)` of regular files. Symlinks are never
/// followed; a symlink or oversized file in a protected role fails the walk.
pub(crate) fn walk_workspace_regular_files(
    canonical_root: &Path,
    max_file_bytes: u64,
) -> Result<Vec<(String, PathBuf, u64)>, VerifyError> {
    let mut builder = WalkBuilder::new(canonical_root);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            !(entry.file_type().is_some_and(|t| t.is_dir())
                && IGNORED_DIRS.contains(&entry.file_name().to_string_lossy().as_ref()))
        });

    let mut out = Vec::new();
    for result in builder.build() {
        let entry = result.map_err(|e| VerifyError::Walk(e.to_string()))?;
        let path = entry.path();
        if path == canonical_root {
            continue;
        }
        let rel = path
            .strip_prefix(canonical_root)
            .map_err(|_| VerifyError::OutsideWorkspace(path.to_path_buf()))?;
        let sym_meta = fs::symlink_metadata(path).map_err(|source| VerifyError::Io {
            path: path.to_path_buf(),
            source,
        })?;

        if sym_meta.file_type().is_symlink() {
            if classify_protected_role(rel).is_some() {
                return Err(VerifyError::SymlinkForbidden(path.to_path_buf()));
            }
            continue;
        }
        if !sym_meta.file_type().is_file() {
            continue;
        }
        let byte_len = sym_meta.len();
        if byte_len > max_file_bytes {
            if classify_protected_role(rel).is_some() {
                return Err(VerifyError::FileTooLarge {
                    path: path.to_path_buf(),
                    size: byte_len,
                    limit: max_file_bytes,
                });
            }
            continue;
        }
        out.push((to_slash_rel_string(rel)?, path.to_path_buf(), byte_len));
    }

    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn collect_explicit_target(
    canonical_root: &Path,
    target: &Path,
    max_file_bytes: u64,
    entries: &mut BTreeMap<String, LockedFileEntry>,
    explicit_dirs: &mut Vec<String>,
) -> Result<(), VerifyError> {
    let sym_meta = fs::symlink_metadata(target).map_err(|source| VerifyError::Io {
        path: target.to_path_buf(),
        source,
    })?;
    if sym_meta.file_type().is_symlink() {
        return Err(VerifyError::SymlinkForbidden(target.to_path_buf()));
    }
    let resolved = target.canonicalize().map_err(|source| VerifyError::Io {
        path: target.to_path_buf(),
        source,
    })?;
    let rel = resolved
        .strip_prefix(canonical_root)
        .map_err(|_| VerifyError::OutsideWorkspace(resolved.clone()))?;

    if sym_meta.is_dir() {
        explicit_dirs.push(to_slash_rel_string(rel)?);
        let dir_entries = fs::read_dir(&resolved).map_err(|source| VerifyError::Io {
            path: resolved.clone(),
            source,
        })?;
        for item in dir_entries {
            let item = item.map_err(|source| VerifyError::Io {
                path: resolved.clone(),
                source,
            })?;
            collect_explicit_target(
                canonical_root,
                &item.path(),
                max_file_bytes,
                entries,
                explicit_dirs,
            )?;
        }
        return Ok(());
    }
    if !sym_meta.is_file() {
        return Err(VerifyError::SymlinkForbidden(resolved));
    }
    let byte_len = sym_meta.len();
    if byte_len > max_file_bytes {
        return Err(VerifyError::FileTooLarge {
            path: resolved,
            size: byte_len,
            limit: max_file_bytes,
        });
    }
    let rel_str = to_slash_rel_string(rel)?;
    let sha256 = sha256_file(&resolved)?;
    entries.entry(rel_str.clone()).or_insert(LockedFileEntry {
        rel_path: rel_str,
        role: ProtectedRole::ExplicitLock,
        byte_len,
        sha256,
    });
    Ok(())
}

pub(crate) fn to_slash_rel_string(rel: &Path) -> Result<String, VerifyError> {
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(os) => parts.push(
                os.to_str()
                    .ok_or_else(|| VerifyError::NonUtf8Path(rel.to_path_buf()))?,
            ),
            Component::CurDir => {}
            _ => return Err(VerifyError::OutsideWorkspace(rel.to_path_buf())),
        }
    }
    if parts.is_empty() {
        return Err(VerifyError::OutsideWorkspace(rel.to_path_buf()));
    }
    Ok(parts.join("/"))
}

/// Length-prefixed, domain-separated hash over sorted `(path, sha256)` pairs.
pub(crate) fn compute_path_hash_root(
    domain: &[u8],
    pairs: impl IntoIterator<Item = (impl AsRef<str>, [u8; 32])>,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    for (rel, digest) in pairs {
        let rel = rel.as_ref();
        hasher.update(u64::try_from(rel.len()).unwrap_or(u64::MAX).to_be_bytes());
        hasher.update(rel.as_bytes());
        hasher.update([0_u8]);
        hasher.update(digest);
    }
    hasher.finalize().into()
}

fn compute_entries_merkle_root(entries: &BTreeMap<String, LockedFileEntry>) -> [u8; 32] {
    compute_path_hash_root(
        b"omk-verify:locked-merkle:v1\n",
        entries.iter().map(|(rel, entry)| (rel, entry.sha256)),
    )
}

fn is_code_extension(lower_name: &str) -> bool {
    [
        ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".py", ".rs",
    ]
    .iter()
    .any(|ext| lower_name.ends_with(ext))
}
