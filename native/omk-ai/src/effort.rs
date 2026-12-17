use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EffortLevel {
    Low = 0,
    Medium = 1,
    High = 2,
    Max = 3,
}

impl EffortLevel {
    pub const fn as_openai_str(self, allow_xhigh: bool) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Max if allow_xhigh => "xhigh",
            Self::Max => "high",
        }
    }

    pub const fn as_anthropic_output_effort(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High | Self::Max => "high",
        }
    }

    pub const fn anthropic_thinking_budget(self) -> Option<u32> {
        match self {
            Self::Low => None,
            Self::Medium => Some(4_096),
            Self::High => Some(12_288),
            Self::Max => Some(24_576),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum AnthropicEffortStyle {
    #[default]
    ThinkingBudget,
    OutputEffort,
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum LocalThinkingStyle {
    /// No-CoT fine-tunes and plain completion models.
    #[default]
    Disabled,
    /// llama-server / Qwen `chat_template_kwargs: {"enable_thinking": bool}`.
    ChatTemplateKwargs,
    /// OpenAI-compatible `reasoning_effort`.
    ReasoningEffort,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdaptiveEffortConfig {
    pub enabled: bool,
    pub baseline_when_disabled: EffortLevel,
    pub allow_openai_xhigh: bool,
}

impl Default for AdaptiveEffortConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            baseline_when_disabled: EffortLevel::Medium,
            allow_openai_xhigh: false,
        }
    }
}

impl AdaptiveEffortConfig {
    /// `OMK_ADAPTIVE_EFFORT`: `0`, `false`, `off`, `no` or `disabled` turn it off; unset is on.
    pub fn from_env_value(raw: Option<&str>) -> Self {
        let disabled = raw.map(str::trim).is_some_and(|v| {
            ["0", "false", "off", "no", "disabled"]
                .iter()
                .any(|off| v.eq_ignore_ascii_case(off))
        });
        Self {
            enabled: !disabled,
            ..Self::default()
        }
    }

    pub fn from_process_env() -> Self {
        Self::from_env_value(std::env::var("OMK_ADAPTIVE_EFFORT").ok().as_deref())
    }

    /// Pick the level for a new epoch. Call it when an epoch starts, never per turn.
    pub fn select_effort(&self, signals: &TurnEffortSignals) -> EffortLevel {
        if !self.enabled {
            return self.baseline_when_disabled;
        }
        if signals.has_oscillation_or_verify_fail
            || signals.consecutive_tool_failures >= 2
            || signals.dag_depth >= 4
            || signals.dag_node_count >= 8
        {
            return EffortLevel::Max;
        }
        if signals.consecutive_tool_failures == 1
            || signals.touched_file_count >= 3
            || signals.dag_depth >= 2
            || signals.dag_node_count >= 4
        {
            return EffortLevel::High;
        }
        if signals.is_read_only_probe && signals.turn_index > 0 {
            return EffortLevel::Low;
        }
        EffortLevel::Medium
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnEffortSignals {
    pub turn_index: u32,
    pub consecutive_tool_failures: u32,
    pub has_oscillation_or_verify_fail: bool,
    pub touched_file_count: u32,
    pub dag_node_count: u32,
    pub dag_depth: u32,
    pub is_read_only_probe: bool,
}

/// Anthropic rejects `max_tokens <= thinking.budget_tokens`; keep 4,096 tokens of headroom.
pub const fn reconcile_anthropic_max_tokens(
    configured_max: u32,
    thinking_budget: Option<u32>,
) -> u32 {
    match thinking_budget {
        Some(budget) => {
            let min_required = budget.saturating_add(4_096);
            if configured_max < min_required {
                min_required
            } else {
                configured_max
            }
        }
        None => configured_max,
    }
}
