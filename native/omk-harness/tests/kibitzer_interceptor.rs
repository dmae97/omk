use omk_harness::{
    BODY_BUDGET_BYTES, CircuitBreakerConfig, InterceptorConfig, KibitzerInterceptorAdapter,
    KibitzerRuleId, KibitzerSignal, NormalizedPath, NudgeBudgetLedger, PreToolDecision,
    PrefixInvariantTranscript, RawToolExecution, SESSION_NUDGE_MAX_TOKENS, SINGLE_NUDGE_MAX_TOKENS,
    StatelessKibitzerEngine, TOTAL_TOOL_RESULT_BUDGET_BYTES, TURN_NUDGE_MAX_TOKENS,
    ToolCallContext, ToolKind, estimate_tokens_conservative, fold_observation_body,
    normalize_logical_path, sha256_digest, tokens_to_max_bytes,
};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn bash(turn: u32, id: &str, mutates: bool, paths: &[&str]) -> ToolCallContext {
    let mut call = ToolCallContext::edit(turn, id, "");
    call.tool_name = "bash".to_string();
    call.kind = ToolKind::BashCommand {
        may_mutate_workspace: mutates,
    };
    call.target_paths = paths.iter().map(|p| (*p).to_string()).collect();
    call
}

fn edit_to(turn: u32, id: &str, path: &str, after: &[u8]) -> (ToolCallContext, RawToolExecution) {
    let mut exec = RawToolExecution::ok("Successfully replaced text.");
    exec.post_edit_sha256 = Some(sha256_digest(after));
    (ToolCallContext::edit(turn, id, path), exec)
}

#[test]
fn token_estimate_and_byte_inverse_are_consistent() {
    assert_eq!(tokens_to_max_bytes(SINGLE_NUDGE_MAX_TOKENS), 336);
    assert_eq!(tokens_to_max_bytes(TURN_NUDGE_MAX_TOKENS), 448);
    assert_eq!(tokens_to_max_bytes(SESSION_NUDGE_MAX_TOKENS), 2_240);
    for tokens in 0..=700_u32 {
        let max = tokens_to_max_bytes(tokens);
        assert!(estimate_tokens_conservative(max) <= tokens);
        assert!(estimate_tokens_conservative(max + 1) > tokens);
    }
}

#[test]
fn folding_never_exceeds_budget_or_splits_a_utf8_character() {
    let alphabet = ["a", "é", "한", "🙈", "\n"];
    for len in (BODY_BUDGET_BYTES - 8)..(BODY_BUDGET_BYTES * 4) {
        if len % 7 != 0 && len > BODY_BUDGET_BYTES + 16 {
            continue;
        }
        let mut raw = String::with_capacity(len + 4);
        let mut i = 0_usize;
        while raw.len() < len {
            raw.push_str(alphabet[i % alphabet.len()]);
            i += 1;
        }
        let folded = fold_observation_body(&raw, BODY_BUDGET_BYTES);
        assert!(folded.body.len() <= BODY_BUDGET_BYTES, "len {len}");
        assert_eq!(folded.was_folded, raw.len() > BODY_BUDGET_BYTES);
    }
}

#[test]
fn folds_10kb_multibyte_output_within_budget_and_spills_original() -> TestResult {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig::default());
    let mut log = String::from("HEADER: cargo test 실행 시작\n");
    for idx in 0..220 {
        log.push_str(&format!(
            "line {idx:03}: 컴파일 경고 및 스택 프레임 추적 데이터 payload_segment_alpha_bravo\n"
        ));
    }
    log.push_str("FOOTER: test result: FAILED. 1 failed; 92 passed;\n");
    assert!(log.len() > 10_240);

    let res = adapter.post_tool_call(
        &bash(1, "fold-1", false, &[]),
        RawToolExecution::err(log.clone()),
    );

    assert!(res.was_folded);
    assert!(res.wire.content.len() <= TOTAL_TOOL_RESULT_BUDGET_BYTES);
    assert!(res.wire.content.starts_with("HEADER: cargo test"));
    assert!(res.wire.content.contains("FOOTER: test result: FAILED."));
    assert!(res.wire.content.contains("[omk:folded total="));
    let spill = res.spilled_sha256.ok_or("expected spilled original")?;
    assert_eq!(adapter.spill_store().get(&spill), Some(log.as_str()));
    Ok(())
}

#[test]
fn detects_a_to_b_to_a_file_hash_oscillation() {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig::default());
    let state_a = b"pub fn compute() -> i32 { 41 }\n";
    let state_b = b"pub fn compute() -> i32 { 42 }\n";

    // Read output carries line anchors, so it is not the file bytes: pass the file hash.
    let mut read = RawToolExecution::ok("1│pub fn compute() -> i32 { 41 }");
    read.file_sha256 = Some(sha256_digest(state_a));
    adapter.post_tool_call(&ToolCallContext::read(1, "r1", "src/lib.rs"), read);

    let (call, exec) = edit_to(2, "e1", "src/lib.rs", state_b);
    let to_b = adapter.post_tool_call(&call, exec);
    assert!(
        !to_b
            .applied_rules
            .contains(&KibitzerRuleId::Kib05EditOscillation)
    );

    let (call, exec) = edit_to(3, "e2", "./src/../src/lib.rs", state_a);
    let back_to_a = adapter.post_tool_call(&call, exec);
    assert!(
        back_to_a
            .applied_rules
            .contains(&KibitzerRuleId::Kib05EditOscillation)
    );
    assert!(back_to_a.wire.content.contains("[omk:kibitzer KIB-05]"));
}

#[test]
fn repeated_generic_edit_messages_without_file_hashes_never_report_oscillation() {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig::default());
    for (turn, output) in [
        "Successfully replaced text.",
        "Applied.",
        "Successfully replaced text.",
    ]
    .into_iter()
    .enumerate()
    {
        let turn = u32::try_from(turn).unwrap_or(0) + 1;
        let res = adapter.post_tool_call(
            &ToolCallContext::edit(turn, format!("e{turn}"), "src/lib.rs"),
            RawToolExecution::ok(output),
        );
        assert!(
            !res.applied_rules
                .contains(&KibitzerRuleId::Kib05EditOscillation),
            "tool output text is not file state (turn {turn})"
        );
    }
}

#[test]
fn invalidates_read_dedup_cache_immediately_after_edit() {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig::default());
    let v1 = "fn alpha() -> bool { true }\n".repeat(25);

    let r1 = adapter.post_tool_call(
        &ToolCallContext::read(1, "r1", "src/alpha.rs"),
        RawToolExecution::ok(v1.clone()),
    );
    assert_eq!(r1.wire.content, v1);

    let r2 = adapter.post_tool_call(
        &ToolCallContext::read(2, "r2", "./src/alpha.rs"),
        RawToolExecution::ok(v1.clone()),
    );
    assert!(
        r2.wire
            .content
            .starts_with("[omk:read-dedup] src/alpha.rs unchanged since turn 1")
    );
    assert!(
        r2.applied_rules
            .contains(&KibitzerRuleId::Kib07ReadDedupHit)
    );

    let (call, exec) = edit_to(3, "e1", "src/alpha.rs", b"changed");
    adapter.post_tool_call(&call, exec);

    let r3 = adapter.post_tool_call(
        &ToolCallContext::read(4, "r3", "src/alpha.rs"),
        RawToolExecution::ok(v1.clone()),
    );
    assert_eq!(r3.wire.content, v1);
    assert!(
        !r3.applied_rules
            .contains(&KibitzerRuleId::Kib07ReadDedupHit)
    );
}

#[test]
fn lock_tests_p0_wins_over_open_circuit_and_read_recovers_circuit() -> TestResult {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig {
        locked_paths: vec!["tests/locked".to_string(), "tests/spec.rs".to_string()],
        circuit_breaker: CircuitBreakerConfig {
            failure_threshold: 2,
        },
        ..InterceptorConfig::default()
    });

    for turn in 1..=2 {
        let call = ToolCallContext::edit(turn, format!("fail-{turn}"), "src/work.rs");
        assert_eq!(adapter.pre_tool_call(&call), PreToolDecision::Proceed);
        let post = adapter.post_tool_call(&call, RawToolExecution::err("oldText not found"));
        assert!(
            post.applied_rules
                .contains(&KibitzerRuleId::Kib06PatchContextMismatch)
        );
        if turn == 2 {
            assert!(
                post.applied_rules
                    .contains(&KibitzerRuleId::Kib04ToolCircuitBreaker)
            );
        }
    }

    let PreToolDecision::ShortCircuit(open) =
        adapter.pre_tool_call(&ToolCallContext::edit(3, "cb", "src/work.rs"))
    else {
        return Err("expected circuit-breaker short-circuit".into());
    };
    assert_eq!(
        open.applied_rules,
        vec![KibitzerRuleId::Kib04ToolCircuitBreaker]
    );

    let mut locked = ToolCallContext::edit(4, "lock", "tests/locked/auth.rs");
    locked.custom_circuit_signature = Some("src/work.rs".to_string());
    let PreToolDecision::ShortCircuit(lock_res) = adapter.pre_tool_call(&locked) else {
        return Err("expected --lock-tests short-circuit".into());
    };
    assert_eq!(
        lock_res.applied_rules,
        vec![KibitzerRuleId::Kib01LockedPathMutation]
    );
    assert!(lock_res.wire.is_error);

    adapter.post_tool_call(
        &ToolCallContext::read(5, "read-fix", "src/work.rs"),
        RawToolExecution::ok("fn work() {}"),
    );
    assert_eq!(
        adapter.pre_tool_call(&ToolCallContext::edit(6, "retry", "src/work.rs")),
        PreToolDecision::Proceed
    );
    Ok(())
}

#[test]
fn mutating_shell_command_cannot_bypass_lock_tests() -> TestResult {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig {
        locked_paths: vec!["tests".to_string()],
        ..InterceptorConfig::default()
    });
    let PreToolDecision::ShortCircuit(res) =
        adapter.pre_tool_call(&bash(1, "sed", true, &["tests/spec.rs"]))
    else {
        return Err("a mutating bash command on a locked path must be blocked".into());
    };
    assert_eq!(
        res.applied_rules,
        vec![KibitzerRuleId::Kib01LockedPathMutation]
    );
    assert_eq!(
        adapter.pre_tool_call(&bash(2, "cat", false, &["tests/spec.rs"])),
        PreToolDecision::Proceed
    );
    Ok(())
}

#[test]
fn home_and_drive_letter_paths_are_escapes() {
    for raw in [
        "~/.ssh/id_rsa",
        "C:\\Windows\\system32",
        "c:/x",
        "/etc/passwd",
        "../outside",
    ] {
        assert!(
            matches!(
                normalize_logical_path(raw),
                NormalizedPath::EscapesWorkspace(_)
            ),
            "{raw} must be an escape"
        );
    }
    assert_eq!(
        normalize_logical_path("./a/../b/c.rs"),
        NormalizedPath::InWorkspace("b/c.rs".to_string())
    );
}

#[test]
fn absolute_paths_inside_workspace_root_are_relative_and_still_locked() -> TestResult {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig {
        workspace_root: Some("/work/repo/".to_string()),
        locked_paths: vec!["tests/spec.rs".to_string()],
        ..InterceptorConfig::default()
    });
    assert_eq!(
        adapter.pre_tool_call(&ToolCallContext::read(1, "r", "/work/repo/src/main.rs")),
        PreToolDecision::Proceed
    );
    let PreToolDecision::ShortCircuit(locked) =
        adapter.pre_tool_call(&ToolCallContext::edit(2, "e", "/work/repo/tests/spec.rs"))
    else {
        return Err("absolute path to a locked file must hit KIB-01".into());
    };
    assert_eq!(
        locked.applied_rules,
        vec![KibitzerRuleId::Kib01LockedPathMutation]
    );
    let PreToolDecision::ShortCircuit(sibling) =
        adapter.pre_tool_call(&ToolCallContext::read(3, "s", "/work/repo-evil/x"))
    else {
        return Err("a sibling directory sharing the root prefix is outside".into());
    };
    assert_eq!(
        sibling.applied_rules,
        vec![KibitzerRuleId::Kib03SandboxBoundaryEscape]
    );
    Ok(())
}

#[test]
fn respects_single_turn_and_session_nudge_caps() {
    let mut ledger = NudgeBudgetLedger::default();
    ledger.sync_turn(1);
    let burst = vec![
        KibitzerSignal::VerificationDrift {
            unverified_edits: 5,
        },
        KibitzerSignal::EditOscillation {
            path: "src/billing/ledger.rs".to_string(),
            cycle_steps: 2,
            oscillations: 2,
        },
        KibitzerSignal::CircuitBreakerOpen {
            tool_name: "apply_patch".to_string(),
            target: "src/billing/ledger.rs".to_string(),
            failures: 3,
        },
        KibitzerSignal::LockedPathMutation {
            path: "tests/e2e/payment_settlement_verification.spec.ts".to_string(),
        },
    ];

    let first = StatelessKibitzerEngine::evaluate(&burst, &ledger);
    assert!(first.estimated_tokens <= SINGLE_NUDGE_MAX_TOKENS);
    assert_eq!(
        first.applied_rules.first(),
        Some(&KibitzerRuleId::Kib01LockedPathMutation)
    );
    ledger.commit(first.estimated_tokens);

    let second = StatelessKibitzerEngine::evaluate(&burst[..3], &ledger);
    ledger.commit(second.estimated_tokens);
    assert!(ledger.turn_tokens_used <= TURN_NUDGE_MAX_TOKENS);

    for turn in 2..=30 {
        ledger.sync_turn(turn);
        let decision = StatelessKibitzerEngine::evaluate(&burst, &ledger);
        ledger.commit(decision.estimated_tokens);
        assert!(ledger.turn_tokens_used <= TURN_NUDGE_MAX_TOKENS);
        assert!(ledger.session_tokens_used <= SESSION_NUDGE_MAX_TOKENS);
    }
    let exhausted = StatelessKibitzerEngine::evaluate(&burst, &ledger);
    assert!(exhausted.appended_suffix.is_empty());
    assert_eq!(exhausted.dropped_rules.len(), 4);
}

fn replay_session() -> Result<PrefixInvariantTranscript, Box<dyn std::error::Error>> {
    let mut adapter = KibitzerInterceptorAdapter::new(InterceptorConfig {
        locked_paths: vec!["tests/invariant.rs".to_string()],
        ..InterceptorConfig::default()
    });
    let mut transcript = PrefixInvariantTranscript::new();
    let body = "fn main() { println!(\"v1 🙈\"); }\n";
    transcript.push_settled(
        &adapter
            .post_tool_call(
                &ToolCallContext::read(1, "c1", "src/main.rs"),
                RawToolExecution::ok(body),
            )
            .wire,
    )?;
    transcript.push_settled(
        &adapter
            .post_tool_call(
                &ToolCallContext::read(2, "c2", "src/main.rs"),
                RawToolExecution::ok(body),
            )
            .wire,
    )?;
    let noisy = format!("oldText not found\n{}", "x".repeat(11_000));
    transcript.push_settled(
        &adapter
            .post_tool_call(
                &ToolCallContext::edit(3, "c3", "src/main.rs"),
                RawToolExecution::err(noisy),
            )
            .wire,
    )?;
    let PreToolDecision::ShortCircuit(locked) =
        adapter.pre_tool_call(&ToolCallContext::edit(4, "c4", "tests/invariant.rs"))
    else {
        return Err("expected locked-path short-circuit".into());
    };
    transcript.push_settled(&locked.wire)?;
    Ok(transcript)
}

#[test]
fn sealed_prefix_bytes_stay_fixed_and_replay_is_byte_identical() -> TestResult {
    let first = replay_session()?;
    let second = replay_session()?;
    assert_eq!(first.len(), 4);
    for count in 1..=first.len() {
        assert_eq!(first.raw_bytes_up_to(count), second.raw_bytes_up_to(count));
        assert_eq!(
            first.prefix_sha256_up_to(count),
            second.prefix_sha256_up_to(count)
        );
    }
    assert_eq!(first.full_prefix_sha256(), second.full_prefix_sha256());
    assert!(first.prefix_sha256_up_to(5).is_none());
    Ok(())
}
