use crate::effort::EffortLevel;
use crate::v4a::{
    V4aError, canonical_to_v4a, strip_optional_markdown_fence, v4a_to_canonical_resolved,
    v4a_to_canonical_syntactic, validate_safe_rel_path,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use sha2::{Digest, Sha256};
use thiserror::Error;

const PATH_KEYS: &[&str] = &["path", "file_path", "filepath", "file", "target_file"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MorphProfile {
    /// edit(path, oldText, newText), write(path, content), read, bash.
    Canonical,
    /// apply_patch(patch) in OpenAI V4A, read, bash.
    OpenAiV4a,
    /// Short schemas for 4B-35B local models, plus fence / trailing-comma / alias recovery.
    LocalCompact,
}

#[derive(Debug, Error)]
pub enum MorphError {
    #[error("failed to parse tool arguments JSON: {0}")]
    InvalidArgumentsJson(String),
    #[error("missing required tool argument '{field}' on tool '{tool}'")]
    MissingRequiredField { tool: String, field: &'static str },
    #[error("V4A patch translation error: {0}")]
    V4a(#[from] V4aError),
    #[error("epoch morph binding mismatch (expected epoch {expected}, got {actual})")]
    EpochMismatch { expected: u64, actual: u64 },
    #[error("batch needs apply_patch; the bound profile has only single-file edit/write")]
    MultiOpRequiresBatchDispatch,
    #[error("serialization error: {0}")]
    Serialization(#[from] serde_json::Error),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CanonicalFileMutation {
    Edit {
        path: String,
        old_text: String,
        new_text: String,
    },
    Write {
        path: String,
        content: String,
    },
    Delete {
        path: String,
    },
    Move {
        from_path: String,
        to_path: String,
        updated_content: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AtomicMutationBatch {
    pub ops: Vec<CanonicalFileMutation>,
}

impl AtomicMutationBatch {
    /// Every path the batch touches, in first-seen order, for lock and boundary checks.
    pub fn all_touched_paths(&self) -> Vec<String> {
        let mut paths: Vec<String> = Vec::new();
        let mut add = |p: &String| {
            if !paths.contains(p) {
                paths.push(p.clone());
            }
        };
        for op in &self.ops {
            match op {
                CanonicalFileMutation::Edit { path, .. }
                | CanonicalFileMutation::Write { path, .. }
                | CanonicalFileMutation::Delete { path } => add(path),
                CanonicalFileMutation::Move {
                    from_path, to_path, ..
                } => {
                    add(from_path);
                    add(to_path);
                }
            }
        }
        paths
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CanonicalToolAction {
    Read {
        path: String,
        offset: Option<u32>,
        limit: Option<u32>,
    },
    MutationBatch(AtomicMutationBatch),
    Bash {
        command: String,
    },
    Passthrough {
        tool_name: String,
        arguments: Value,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderToolCallWire {
    pub id: String,
    pub name: String,
    pub arguments_json: String,
}

/// Everything that shapes the cached request prefix for one epoch: the tool profile, its
/// schemas sealed once as raw JSON, and the reasoning effort. A different effort or profile
/// needs a new binding (a new epoch); within an epoch the bytes never change.
#[derive(Debug, Clone)]
pub struct EpochToolBinding {
    epoch_id: u64,
    profile: MorphProfile,
    effort: EffortLevel,
    anthropic_tools_sealed: Box<RawValue>,
    openai_tools_sealed: Box<RawValue>,
    tools_sha256: [u8; 32],
}

impl EpochToolBinding {
    pub fn bind(
        epoch_id: u64,
        profile: MorphProfile,
        effort: EffortLevel,
    ) -> Result<Self, MorphError> {
        let specs = build_profile_specs(profile);
        let anthropic: Vec<Value> = specs
            .iter()
            .map(|s| json!({ "name": s.name, "description": s.description, "input_schema": s.parameters }))
            .collect();
        let openai: Vec<Value> = specs
            .iter()
            .map(|s| {
                json!({
                    "type": "function",
                    "function": { "name": s.name, "description": s.description, "parameters": s.parameters }
                })
            })
            .collect();
        let anthropic_str = serde_json::to_string(&anthropic)?;
        let openai_str = serde_json::to_string(&openai)?;

        let mut hasher = Sha256::new();
        hasher.update(anthropic_str.as_bytes());
        hasher.update(b"\n");
        hasher.update(openai_str.as_bytes());
        Ok(Self {
            epoch_id,
            profile,
            effort,
            tools_sha256: hasher.finalize().into(),
            anthropic_tools_sealed: RawValue::from_string(anthropic_str)?,
            openai_tools_sealed: RawValue::from_string(openai_str)?,
        })
    }

    /// Deterministic profile choice from the morphing flag and model id.
    pub fn select_profile_for_model(
        morphing_enabled: bool,
        model_id: &str,
        is_local: bool,
    ) -> MorphProfile {
        if !morphing_enabled {
            return MorphProfile::Canonical;
        }
        if is_local {
            return MorphProfile::LocalCompact;
        }
        let lower = model_id.to_ascii_lowercase();
        if lower.starts_with("gpt-5")
            || lower.starts_with("gpt-4.1")
            || lower.contains("codex")
            || lower.starts_with("o3")
            || lower.starts_with("o4")
        {
            MorphProfile::OpenAiV4a
        } else {
            MorphProfile::Canonical
        }
    }

    pub const fn epoch_id(&self) -> u64 {
        self.epoch_id
    }

    pub const fn profile(&self) -> MorphProfile {
        self.profile
    }

    pub const fn effort(&self) -> EffortLevel {
        self.effort
    }

    pub const fn tools_sha256(&self) -> [u8; 32] {
        self.tools_sha256
    }

    pub fn anthropic_tools_raw(&self) -> &RawValue {
        &self.anthropic_tools_sealed
    }

    pub fn openai_tools_raw(&self) -> &RawValue {
        &self.openai_tools_sealed
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct ToolMorphCodec;

impl ToolMorphCodec {
    /// Decode a model tool call into a canonical action. With `file_reader`, V4A hunks are
    /// resolved against the file; without it they are converted syntactically.
    pub fn decode_tool_call<F>(
        binding: &EpochToolBinding,
        expected_epoch: u64,
        tool_name: &str,
        raw_arguments: &str,
        file_reader: Option<&F>,
    ) -> Result<CanonicalToolAction, MorphError>
    where
        F: Fn(&str) -> Option<String>,
    {
        if binding.epoch_id() != expected_epoch {
            return Err(MorphError::EpochMismatch {
                expected: expected_epoch,
                actual: binding.epoch_id(),
            });
        }
        let name = tool_name.trim();
        if name == "apply_patch" {
            let patch = extract_patch_payload(raw_arguments)?;
            let batch = match file_reader {
                Some(reader) => v4a_to_canonical_resolved(&patch, reader)?,
                None => v4a_to_canonical_syntactic(&patch)?,
            };
            return Ok(CanonicalToolAction::MutationBatch(batch));
        }

        let args = parse_arguments_json(
            raw_arguments,
            binding.profile() == MorphProfile::LocalCompact,
        )?;
        let required = |keys: &[&str], field: &'static str| {
            extract_string_alias(&args, keys).ok_or_else(|| MorphError::MissingRequiredField {
                tool: name.to_string(),
                field,
            })
        };

        match name {
            "edit" | "replace_in_file" => {
                let path = validate_safe_rel_path(&required(PATH_KEYS, "path")?)?;
                let old_text = required(
                    &["oldText", "old_text", "old_str", "old_string", "search"],
                    "oldText",
                )?;
                let new_text = required(
                    &["newText", "new_text", "new_str", "new_string", "replace"],
                    "newText",
                )?;
                Ok(single(CanonicalFileMutation::Edit {
                    path,
                    old_text,
                    new_text,
                }))
            }
            "write" | "write_file" => {
                let path = validate_safe_rel_path(&required(PATH_KEYS, "path")?)?;
                let content = required(&["content", "text", "body", "file_text"], "content")?;
                Ok(single(CanonicalFileMutation::Write { path, content }))
            }
            "read" | "read_file" => Ok(CanonicalToolAction::Read {
                path: validate_safe_rel_path(&required(PATH_KEYS, "path")?)?,
                offset: extract_u32_alias(&args, &["offset", "start_line", "line"]),
                limit: extract_u32_alias(&args, &["limit", "max_lines", "count"]),
            }),
            "bash" | "shell" => Ok(CanonicalToolAction::Bash {
                command: required(&["command", "cmd", "script"], "command")?,
            }),
            other => Ok(CanonicalToolAction::Passthrough {
                tool_name: other.to_string(),
                arguments: args,
            }),
        }
    }

    /// Encode a canonical batch in the bound profile's wire form (edit/write or apply_patch).
    pub fn encode_mutation_call(
        binding: &EpochToolBinding,
        call_id: impl Into<String>,
        batch: &AtomicMutationBatch,
    ) -> Result<ProviderToolCallWire, MorphError> {
        let id = call_id.into();
        if binding.profile() == MorphProfile::OpenAiV4a {
            return Ok(ProviderToolCallWire {
                id,
                name: "apply_patch".to_string(),
                arguments_json: serde_json::to_string(
                    &json!({ "patch": canonical_to_v4a(batch)? }),
                )?,
            });
        }
        let [only] = batch.ops.as_slice() else {
            return Err(MorphError::MultiOpRequiresBatchDispatch);
        };
        let (name, arguments) = match only {
            CanonicalFileMutation::Edit {
                path,
                old_text,
                new_text,
            } => (
                "edit",
                json!({ "path": validate_safe_rel_path(path)?, "oldText": old_text, "newText": new_text }),
            ),
            CanonicalFileMutation::Write { path, content } => (
                "write",
                json!({ "path": validate_safe_rel_path(path)?, "content": content }),
            ),
            CanonicalFileMutation::Delete { .. } | CanonicalFileMutation::Move { .. } => {
                return Err(MorphError::MultiOpRequiresBatchDispatch);
            }
        };
        Ok(ProviderToolCallWire {
            id,
            name: name.to_string(),
            arguments_json: serde_json::to_string(&arguments)?,
        })
    }
}

fn single(op: CanonicalFileMutation) -> CanonicalToolAction {
    CanonicalToolAction::MutationBatch(AtomicMutationBatch { ops: vec![op] })
}

struct ToolSpec {
    name: &'static str,
    description: &'static str,
    parameters: Value,
}

fn object_schema(props: &[(&str, &str)], required: &[&str], strict: bool) -> Value {
    let mut properties = serde_json::Map::new();
    for (name, ty) in props {
        let mut prop = json!({ "type": ty });
        if strict && *ty == "integer" {
            prop["minimum"] = json!(1);
        }
        properties.insert((*name).to_string(), prop);
    }
    let mut schema = json!({ "type": "object", "properties": properties, "required": required });
    if strict {
        schema["additionalProperties"] = json!(false);
    }
    schema
}

fn build_profile_specs(profile: MorphProfile) -> Vec<ToolSpec> {
    let strict = profile != MorphProfile::LocalCompact;
    let compact = !strict;
    let read = ToolSpec {
        name: "read",
        description: if compact {
            "Read file."
        } else {
            "Read workspace file contents with optional line offset and limit."
        },
        parameters: object_schema(
            &[
                ("path", "string"),
                ("offset", "integer"),
                ("limit", "integer"),
            ],
            &["path"],
            strict,
        ),
    };
    let bash = ToolSpec {
        name: "bash",
        description: if compact {
            "Run shell command."
        } else {
            "Execute command inside fail-closed workspace sandbox."
        },
        parameters: object_schema(&[("command", "string")], &["command"], strict),
    };
    if profile == MorphProfile::OpenAiV4a {
        return vec![
            read,
            ToolSpec {
                name: "apply_patch",
                description: "Apply V4A patch (*** Begin Patch ... *** End Patch) to add, update, move, or delete workspace files.",
                parameters: object_schema(&[("patch", "string")], &["patch"], true),
            },
            bash,
        ];
    }
    vec![
        read,
        ToolSpec {
            name: "edit",
            description: if compact {
                "Replace oldText with newText in path."
            } else {
                "Replace exact oldText with newText in a workspace file."
            },
            parameters: object_schema(
                &[
                    ("path", "string"),
                    ("oldText", "string"),
                    ("newText", "string"),
                ],
                &["path", "oldText", "newText"],
                strict,
            ),
        },
        ToolSpec {
            name: "write",
            description: if compact {
                "Write content to path."
            } else {
                "Create or overwrite a workspace file with full content."
            },
            parameters: object_schema(
                &[("path", "string"), ("content", "string")],
                &["path", "content"],
                strict,
            ),
        },
        bash,
    ]
}

fn extract_patch_payload(raw_arguments: &str) -> Result<String, MorphError> {
    let trimmed = raw_arguments.trim();
    if trimmed.contains("*** Begin Patch") && !trimmed.starts_with('{') {
        return Ok(trimmed.to_string());
    }
    let parsed = parse_arguments_json(trimmed, true)?;
    if let Some(s) = parsed.as_str() {
        return Ok(s.to_string());
    }
    extract_string_alias(&parsed, &["patch", "input", "diff", "v4a_patch"]).ok_or_else(|| {
        MorphError::MissingRequiredField {
            tool: "apply_patch".to_string(),
            field: "patch",
        }
    })
}

fn parse_arguments_json(raw: &str, allow_compact_recovery: bool) -> Result<Value, MorphError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(json!({}));
    }
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Ok(val);
    }
    if !allow_compact_recovery {
        return Err(MorphError::InvalidArgumentsJson(trimmed.to_string()));
    }
    let unfenced = strip_optional_markdown_fence(trimmed).trim();
    serde_json::from_str::<Value>(&strip_json_trailing_commas(unfenced))
        .map_err(|e| MorphError::InvalidArgumentsJson(format!("{e}: {unfenced}")))
}

/// Drop a comma that directly precedes `}` or `]`, leaving string literals untouched.
fn strip_json_trailing_commas(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut in_string = false;
    let mut escaped = false;
    for (idx, ch) in src.char_indices() {
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if ch == '"' {
            in_string = true;
        } else if ch == ',' {
            let next = bytes[idx + 1..].iter().find(|b| !b.is_ascii_whitespace());
            if matches!(next, Some(b'}' | b']')) {
                continue;
            }
        }
        out.push(ch);
    }
    out
}

fn extract_string_alias(val: &Value, keys: &[&str]) -> Option<String> {
    let obj = val.as_object()?;
    keys.iter()
        .find_map(|k| obj.get(*k).and_then(Value::as_str).map(str::to_string))
}

fn extract_u32_alias(val: &Value, keys: &[&str]) -> Option<u32> {
    let obj = val.as_object()?;
    keys.iter().find_map(|k| {
        let v = obj.get(*k)?;
        v.as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
    })
}
