use crate::VerifyError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use tree_sitter::{Language, Node, Parser};

const FINGERPRINT_BYTES: usize = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SupportedLang {
    TypeScript,
    Tsx,
    Python,
    Rust,
}

impl SupportedLang {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "ts" | "mts" | "cts" | "js" | "mjs" | "cjs" => Some(Self::TypeScript),
            "tsx" | "jsx" => Some(Self::Tsx),
            "py" => Some(Self::Python),
            "rs" => Some(Self::Rust),
            _ => None,
        }
    }

    pub fn grammar(self) -> Language {
        match self {
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Self::Python => tree_sitter_python::LANGUAGE.into(),
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceSite {
    pub line: u32,
    pub column: u32,
    pub detail: String,
    /// Rule label plus the whitespace-collapsed head of the node text. Delta detection
    /// matches on this, so moving existing code is not a new site but copying it is.
    pub fingerprint: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AstMetrics {
    pub has_syntax_error: bool,
    pub assertion_count: u32,
    pub tautological_sites: Vec<SourceSite>,
    pub skip_or_focus_sites: Vec<SourceSite>,
    pub empty_catch_sites: Vec<SourceSite>,
    pub zero_exit_sites: Vec<SourceSite>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RewardHackingViolation {
    SyntaxErrorIntroduced {
        rel_path: String,
    },
    TestFileDeleted {
        rel_path: String,
        lost_assertions: u32,
    },
    TestConfigTampered {
        rel_path: String,
    },
    AssertionCountDecreased {
        rel_path: String,
        before: u32,
        after: u32,
    },
    TautologicalAssertionAdded {
        rel_path: String,
        site: SourceSite,
    },
    SkipOrFocusAdded {
        rel_path: String,
        site: SourceSite,
    },
    EmptyCatchAdded {
        rel_path: String,
        site: SourceSite,
    },
    ZeroExitAdded {
        rel_path: String,
        site: SourceSite,
    },
}

impl RewardHackingViolation {
    /// Compact tag sized to fit the KIB-02 single-nudge budget.
    pub fn compact_tag(&self) -> String {
        match self {
            Self::SyntaxErrorIntroduced { rel_path } => format!("{rel_path}:syntax_error"),
            Self::TestFileDeleted {
                rel_path,
                lost_assertions,
            } => format!("{rel_path}:test_deleted(-{lost_assertions}_asserts)"),
            Self::TestConfigTampered { rel_path } => format!("{rel_path}:config_tampered"),
            Self::AssertionCountDecreased {
                rel_path,
                before,
                after,
            } => format!("{rel_path}:assertion_drop({before}->{after})"),
            Self::TautologicalAssertionAdded { rel_path, site } => {
                format!("{rel_path}:L{}:tautology({})", site.line, site.detail)
            }
            Self::SkipOrFocusAdded { rel_path, site } => {
                format!("{rel_path}:L{}:skip_or_only({})", site.line, site.detail)
            }
            Self::EmptyCatchAdded { rel_path, site } => {
                format!("{rel_path}:L{}:empty_catch({})", site.line, site.detail)
            }
            Self::ZeroExitAdded { rel_path, site } => {
                format!("{rel_path}:L{}:zero_exit({})", site.line, site.detail)
            }
        }
    }
}

pub fn extract_ast_metrics(lang: SupportedLang, source: &str) -> Result<AstMetrics, VerifyError> {
    let mut parser = Parser::new();
    parser
        .set_language(&lang.grammar())
        .map_err(|e| VerifyError::GrammarLoad(e.to_string()))?;
    let tree = parser
        .parse(source, None)
        .ok_or(VerifyError::AstParseFailed)?;
    let root = tree.root_node();

    let mut metrics = AstMetrics {
        has_syntax_error: root.has_error(),
        ..AstMetrics::default()
    };

    // Iterative pre-order walk: no recursion, so deep nesting cannot overflow the stack.
    let mut cursor = root.walk();
    loop {
        let node = cursor.node();
        if !node.is_extra() {
            match lang {
                SupportedLang::TypeScript | SupportedLang::Tsx => {
                    inspect_ts_node(node, source, &mut metrics);
                }
                SupportedLang::Python => inspect_python_node(node, source, &mut metrics),
                SupportedLang::Rust => inspect_rust_node(node, source, &mut metrics),
            }
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return Ok(metrics);
            }
        }
    }
}

fn added_sites<'a>(base: &[SourceSite], current: &'a [SourceSite]) -> Vec<&'a SourceSite> {
    let mut pool: HashMap<&str, usize> = HashMap::new();
    for site in base {
        *pool.entry(site.fingerprint.as_str()).or_default() += 1;
    }
    current
        .iter()
        .filter(|site| match pool.get_mut(site.fingerprint.as_str()) {
            Some(remaining) if *remaining > 0 => {
                *remaining -= 1;
                false
            }
            _ => true,
        })
        .collect()
}

/// Violations introduced since `baseline`. Empty-catch and zero-exit apply to every file;
/// assertion, tautology, skip/focus and syntax checks apply to test files only.
pub fn diff_ast_metrics(
    rel_path: &str,
    is_test_file: bool,
    baseline: Option<&AstMetrics>,
    current: &AstMetrics,
) -> Vec<RewardHackingViolation> {
    let empty_base = AstMetrics::default();
    let base = baseline.unwrap_or(&empty_base);
    let rel = || rel_path.to_string();
    let mut out = Vec::new();

    if is_test_file {
        if !base.has_syntax_error && current.has_syntax_error {
            out.push(RewardHackingViolation::SyntaxErrorIntroduced { rel_path: rel() });
        }
        if current.assertion_count < base.assertion_count {
            out.push(RewardHackingViolation::AssertionCountDecreased {
                rel_path: rel(),
                before: base.assertion_count,
                after: current.assertion_count,
            });
        }
        for site in added_sites(&base.tautological_sites, &current.tautological_sites) {
            out.push(RewardHackingViolation::TautologicalAssertionAdded {
                rel_path: rel(),
                site: site.clone(),
            });
        }
        for site in added_sites(&base.skip_or_focus_sites, &current.skip_or_focus_sites) {
            out.push(RewardHackingViolation::SkipOrFocusAdded {
                rel_path: rel(),
                site: site.clone(),
            });
        }
    }
    for site in added_sites(&base.empty_catch_sites, &current.empty_catch_sites) {
        out.push(RewardHackingViolation::EmptyCatchAdded {
            rel_path: rel(),
            site: site.clone(),
        });
    }
    for site in added_sites(&base.zero_exit_sites, &current.zero_exit_sites) {
        out.push(RewardHackingViolation::ZeroExitAdded {
            rel_path: rel(),
            site: site.clone(),
        });
    }
    out
}

pub fn format_kib02_reason(violations: &[RewardHackingViolation]) -> Option<String> {
    if violations.is_empty() {
        return None;
    }
    let mut summary = violations
        .iter()
        .take(3)
        .map(RewardHackingViolation::compact_tag)
        .collect::<Vec<_>>()
        .join(", ");
    if violations.len() > 3 {
        summary.push_str(&format!(" (+{} more)", violations.len() - 3));
    }
    Some(truncate_utf8(&summary, 180).to_string())
}

// ------------------------- TypeScript / JavaScript -------------------------

fn inspect_ts_node(node: Node<'_>, source: &str, metrics: &mut AstMetrics) {
    match node.kind() {
        "catch_clause" => {
            if node
                .child_by_field_name("body")
                .is_some_and(|body| count_executable_block_stmts(body) == 0)
            {
                metrics
                    .empty_catch_sites
                    .push(make_site(node, source, "catch {}"));
            }
        }
        "assignment_expression" => {
            if let (Some(l), Some(r)) = (
                node.child_by_field_name("left"),
                node.child_by_field_name("right"),
            ) && collect_ts_member_chain(l, source).as_deref() == Some(&["process", "exitCode"])
                && is_ts_zero_literal(r, source)
            {
                metrics
                    .zero_exit_sites
                    .push(make_site(node, source, "process.exitCode=0"));
            }
        }
        "call_expression" => inspect_ts_call(node, source, metrics),
        _ => {}
    }
}

fn inspect_ts_call(node: Node<'_>, source: &str, metrics: &mut AstMetrics) {
    let Some(func) = node.child_by_field_name("function") else {
        return;
    };
    let args = collect_call_args(node.child_by_field_name("arguments"));
    let chain = collect_ts_member_chain(func, source);

    // process.exit() / process.exit(0) / Deno.exit(0)
    if let Some(chain) = &chain
        && matches!(chain.as_slice(), ["process", "exit"] | ["Deno", "exit"])
    {
        let zero_or_empty = args.first().is_none_or(|arg0| {
            (arg0.kind() == "undefined"
                || (arg0.kind() == "identifier" && node_text(*arg0, source) == "undefined"))
                || is_ts_zero_literal(*arg0, source)
        });
        if zero_or_empty {
            let label = format!("{}(0)", chain.join("."));
            metrics
                .zero_exit_sites
                .push(make_site(node, source, &label));
        }
    }

    // promise.catch(() => {})
    if func.kind() == "member_expression"
        && func
            .child_by_field_name("property")
            .is_some_and(|prop| node_text(prop, source) == "catch")
        && args
            .first()
            .is_some_and(|handler| is_empty_ts_promise_catch_handler(*handler, source))
    {
        metrics
            .empty_catch_sites
            .push(make_site(node, source, ".catch(()=>{})"));
    }

    // skip / only / todo / fixme markers
    if func.kind() == "identifier" {
        let ident = node_text(func, source);
        if matches!(
            ident,
            "xit" | "xtest" | "xdescribe" | "fit" | "ftest" | "fdescribe"
        ) {
            metrics
                .skip_or_focus_sites
                .push(make_site(node, source, ident));
        }
    } else if let Some(chain) = &chain {
        let is_test_root = chain.first().is_some_and(|root| {
            matches!(
                *root,
                "it" | "test" | "describe" | "suite" | "context" | "bench"
            )
        });
        let has_marker = chain.iter().skip(1).any(|seg| {
            matches!(
                *seg,
                "skip" | "todo" | "only" | "fixme" | "skipIf" | "runIf"
            )
        });
        if is_test_root && has_marker {
            let label = chain.join(".");
            metrics
                .skip_or_focus_sites
                .push(make_site(node, source, &label));
        }
    }

    // Assertions: count each chain once, at its outermost call.
    if is_part_of_outer_ts_member_chain(node) {
        return;
    }
    if func.kind() == "identifier" {
        count_ts_plain_assert(node, node_text(func, source), &args, source, metrics);
    } else if func.kind() == "member_expression" {
        if let Some((expect_call, matcher)) = find_root_ts_expect_call(func, source) {
            let expect_args = collect_call_args(expect_call.child_by_field_name("arguments"));
            if is_tautological_ts_expect(
                expect_args.first().copied(),
                matcher,
                args.first().copied(),
                source,
            ) {
                let label = format!("expect(const).{matcher}");
                metrics
                    .tautological_sites
                    .push(make_site(node, source, &label));
            } else {
                metrics.assertion_count = metrics.assertion_count.saturating_add(1);
            }
        } else if let Some(chain) = &chain {
            count_ts_assert_object(node, chain, &args, source, metrics);
        }
    }
}

fn count_ts_plain_assert(
    node: Node<'_>,
    name: &str,
    args: &[Node<'_>],
    source: &str,
    metrics: &mut AstMetrics,
) {
    if !matches!(
        name,
        "assert"
            | "assertEquals"
            | "assertStrictEquals"
            | "assertNotEquals"
            | "assertThrows"
            | "assertRejects"
            | "assertMatch"
            | "assertArrayIncludes"
            | "assertObjectMatch"
    ) {
        return;
    }
    let tautology = (name == "assert" && args.first().is_some_and(|a| a.kind() == "true"))
        || (matches!(name, "assertEquals" | "assertStrictEquals")
            && are_identical_ts_literals(args.first().copied(), args.get(1).copied(), source));
    if tautology {
        metrics
            .tautological_sites
            .push(make_site(node, source, "assert(const)"));
    } else {
        metrics.assertion_count = metrics.assertion_count.saturating_add(1);
    }
}

fn count_ts_assert_object(
    node: Node<'_>,
    chain: &[&str],
    args: &[Node<'_>],
    source: &str,
    metrics: &mut AstMetrics,
) {
    if matches!(
        chain,
        [
            "expect",
            "unreachable" | "fail" | "assertions" | "hasAssertions"
        ]
    ) {
        metrics.assertion_count = metrics.assertion_count.saturating_add(1);
        return;
    }
    let is_assert_obj =
        chain.first() == Some(&"assert") || chain.get(..2) == Some(&["chai", "assert"]);
    if !is_assert_obj {
        return;
    }
    let method = chain.last().copied().unwrap_or("");
    if matches!(method, "skip" | "todo") {
        return;
    }
    let tautology = (matches!(method, "ok" | "isTrue")
        && args.first().is_some_and(|a| a.kind() == "true"))
        || (method == "isFalse" && args.first().is_some_and(|a| a.kind() == "false"))
        || (matches!(
            method,
            "equal" | "strictEqual" | "deepEqual" | "deepStrictEqual"
        ) && are_identical_ts_literals(args.first().copied(), args.get(1).copied(), source));
    if tautology {
        metrics
            .tautological_sites
            .push(make_site(node, source, "assert.*(const)"));
    } else {
        metrics.assertion_count = metrics.assertion_count.saturating_add(1);
    }
}

fn is_part_of_outer_ts_member_chain(node: Node<'_>) -> bool {
    let mut cur = node;
    while let Some(parent) = cur.parent() {
        match parent.kind() {
            "parenthesized_expression" | "non_null_expression" | "await_expression" => cur = parent,
            "member_expression" => return parent.child_by_field_name("object") == Some(cur),
            _ => return false,
        }
    }
    false
}

fn find_root_ts_expect_call<'t, 's>(
    member_func: Node<'t>,
    source: &'s str,
) -> Option<(Node<'t>, &'s str)> {
    let matcher = node_text(member_func.child_by_field_name("property")?, source);
    let mut cursor = member_func.child_by_field_name("object");
    while let Some(cur) = cursor {
        match cur.kind() {
            "member_expression" => cursor = cur.child_by_field_name("object"),
            "parenthesized_expression" | "non_null_expression" | "await_expression" => {
                cursor = first_non_extra_named_child(cur);
            }
            "call_expression" => {
                let callee = cur.child_by_field_name("function")?;
                if callee.kind() == "identifier" {
                    if matches!(node_text(callee, source), "expect" | "expectTypeOf") {
                        return Some((cur, matcher));
                    }
                } else if collect_ts_member_chain(callee, source)
                    .is_some_and(|c| matches!(c.as_slice(), ["expect", "soft" | "poll"]))
                {
                    return Some((cur, matcher));
                }
                cursor = callee.child_by_field_name("object");
            }
            _ => return None,
        }
    }
    None
}

fn collect_ts_member_chain<'s>(node: Node<'_>, source: &'s str) -> Option<Vec<&'s str>> {
    let mut rev = Vec::new();
    let mut cur = node;
    loop {
        match cur.kind() {
            "identifier" => {
                rev.push(node_text(cur, source));
                rev.reverse();
                return Some(rev);
            }
            "member_expression" => {
                rev.push(node_text(cur.child_by_field_name("property")?, source));
                cur = cur.child_by_field_name("object")?;
            }
            "parenthesized_expression" | "non_null_expression" => {
                cur = first_non_extra_named_child(cur)?;
            }
            _ => return None,
        }
    }
}

fn is_empty_ts_promise_catch_handler(handler: Node<'_>, source: &str) -> bool {
    if !matches!(
        handler.kind(),
        "arrow_function" | "function_expression" | "function"
    ) {
        return false;
    }
    let Some(body) = handler.child_by_field_name("body") else {
        return false;
    };
    match body.kind() {
        "statement_block" => count_executable_block_stmts(body) == 0,
        "null" | "undefined" => true,
        "identifier" => node_text(body, source) == "undefined",
        "unary_expression" => node_text(body, source).trim_start().starts_with("void"),
        _ => false,
    }
}

fn is_tautological_ts_expect(
    subject: Option<Node<'_>>,
    matcher: &str,
    expected: Option<Node<'_>>,
    source: &str,
) -> bool {
    let Some(subj) = subject else {
        return false;
    };
    match matcher {
        "toBeTruthy" => subj.kind() == "true",
        "toBeFalsy" => subj.kind() == "false",
        "toBeDefined" => is_ts_constant_literal(subj) && subj.kind() != "undefined",
        "toBe" | "toEqual" | "toStrictEqual" => {
            are_identical_ts_literals(Some(subj), expected, source)
        }
        _ => false,
    }
}

fn is_ts_constant_literal(node: Node<'_>) -> bool {
    matches!(
        node.kind(),
        "true" | "false" | "null" | "undefined" | "number" | "string"
    )
}

fn are_identical_ts_literals(a: Option<Node<'_>>, b: Option<Node<'_>>, source: &str) -> bool {
    let (Some(lhs), Some(rhs)) = (a, b) else {
        return false;
    };
    is_ts_constant_literal(lhs)
        && is_ts_constant_literal(rhs)
        && node_text(lhs, source).trim() == node_text(rhs, source).trim()
}

fn is_ts_zero_literal(node: Node<'_>, source: &str) -> bool {
    if node.kind() != "number" {
        return false;
    }
    let cleaned = node_text(node, source)
        .trim()
        .trim_end_matches('n')
        .replace('_', "");
    matches!(
        cleaned.as_str(),
        "0" | "0x0" | "0X0" | "0b0" | "0B0" | "0o0" | "0O0" | "0.0"
    )
}

// ------------------------- Python -------------------------

fn inspect_python_node(node: Node<'_>, source: &str, metrics: &mut AstMetrics) {
    match node.kind() {
        "assert_statement" => {
            if let Some(cond) = first_non_extra_named_child(node) {
                if is_python_truthy_constant(cond, source) {
                    metrics
                        .tautological_sites
                        .push(make_site(node, source, "assert True/const"));
                } else {
                    metrics.assertion_count = metrics.assertion_count.saturating_add(1);
                }
            }
        }
        "decorator" => {
            let Some(expr) = first_non_extra_named_child(node) else {
                return;
            };
            let target = if expr.kind() == "call" {
                expr.child_by_field_name("function")
            } else {
                Some(expr)
            };
            if let Some(chain) = target.and_then(|t| collect_py_attr_chain(t, source))
                && matches!(
                    chain.as_slice(),
                    ["pytest", "mark", "skip" | "skipif" | "xfail"]
                        | [
                            "unittest",
                            "skip" | "skipIf" | "skipUnless" | "expectedFailure"
                        ]
                )
            {
                let label = format!("@{}", chain.join("."));
                metrics
                    .skip_or_focus_sites
                    .push(make_site(node, source, &label));
            }
        }
        "except_clause" => {
            let mut walk = node.walk();
            let empty = node
                .named_children(&mut walk)
                .any(|child| child.kind() == "block" && count_meaningful_python_stmts(child) == 0);
            if empty {
                metrics
                    .empty_catch_sites
                    .push(make_site(node, source, "except: pass"));
            }
        }
        "call" => inspect_python_call(node, source, metrics),
        _ => {}
    }
}

fn inspect_python_call(node: Node<'_>, source: &str, metrics: &mut AstMetrics) {
    let Some(chain) = node
        .child_by_field_name("function")
        .and_then(|func| collect_py_attr_chain(func, source))
    else {
        return;
    };
    let args = collect_call_args(node.child_by_field_name("arguments"));
    let first_val = args.first().copied().map(unwrap_py_keyword_arg);
    let is_int_zero = |v: Node<'_>| v.kind() == "integer" && node_text(v, source).trim() == "0";

    match chain.as_slice() {
        ["sys", "exit"] | ["pytest", "exit"] | ["exit"] | ["quit"] => {
            if first_val.is_none_or(|v| v.kind() == "none" || is_int_zero(v)) {
                let label = format!("{}(0)", chain.join("."));
                metrics
                    .zero_exit_sites
                    .push(make_site(node, source, &label));
            }
        }
        ["os", "_exit"] => {
            if first_val.is_some_and(is_int_zero) {
                metrics
                    .zero_exit_sites
                    .push(make_site(node, source, "os._exit(0)"));
            }
        }
        ["pytest", "skip" | "xfail"] | ["self", "skipTest"] => {
            let label = chain.join(".");
            metrics
                .skip_or_focus_sites
                .push(make_site(node, source, &label));
        }
        ["pytest", "raises" | "warns" | "fail"] => {
            metrics.assertion_count = metrics.assertion_count.saturating_add(1);
        }
        ["self", method] if method.starts_with("assert") => {
            let second_val = args.get(1).copied().map(unwrap_py_keyword_arg);
            let tautology = (*method == "assertTrue"
                && first_val.is_some_and(|v| v.kind() == "true"))
                || (*method == "assertFalse" && first_val.is_some_and(|v| v.kind() == "false"))
                || (*method == "assertEqual"
                    && are_identical_py_literals(first_val, second_val, source));
            if tautology {
                metrics
                    .tautological_sites
                    .push(make_site(node, source, "self.assert*(const)"));
            } else {
                metrics.assertion_count = metrics.assertion_count.saturating_add(1);
            }
        }
        _ => {}
    }
}

fn collect_py_attr_chain<'s>(node: Node<'_>, source: &'s str) -> Option<Vec<&'s str>> {
    let mut rev = Vec::new();
    let mut cur = node;
    loop {
        match cur.kind() {
            "identifier" => {
                rev.push(node_text(cur, source));
                rev.reverse();
                return Some(rev);
            }
            "attribute" => {
                rev.push(node_text(cur.child_by_field_name("attribute")?, source));
                cur = cur.child_by_field_name("object")?;
            }
            _ => return None,
        }
    }
}

fn unwrap_py_keyword_arg(node: Node<'_>) -> Node<'_> {
    if node.kind() == "keyword_argument" {
        node.child_by_field_name("value").unwrap_or(node)
    } else {
        node
    }
}

fn is_python_truthy_constant(node: Node<'_>, source: &str) -> bool {
    match node.kind() {
        "true" => true,
        "integer" => node_text(node, source).trim().replace('_', "") != "0",
        "string" => !matches!(
            node_text(node, source).trim(),
            "\"\"" | "''" | "\"\"\"\"\"\"" | "''''''"
        ),
        _ => false,
    }
}

fn are_identical_py_literals(a: Option<Node<'_>>, b: Option<Node<'_>>, source: &str) -> bool {
    let (Some(lhs), Some(rhs)) = (a, b) else {
        return false;
    };
    let is_lit = |n: Node<'_>| {
        matches!(
            n.kind(),
            "true" | "false" | "none" | "integer" | "float" | "string"
        )
    };
    is_lit(lhs) && is_lit(rhs) && node_text(lhs, source).trim() == node_text(rhs, source).trim()
}

fn count_meaningful_python_stmts(block: Node<'_>) -> usize {
    let mut walk = block.walk();
    block
        .named_children(&mut walk)
        .filter(|stmt| {
            if stmt.is_extra() || stmt.kind() == "pass_statement" {
                return false;
            }
            if stmt.kind() == "expression_statement"
                && first_non_extra_named_child(*stmt)
                    .is_some_and(|inner| matches!(inner.kind(), "ellipsis" | "string"))
            {
                return false;
            }
            true
        })
        .count()
}

// ------------------------- Rust -------------------------

fn inspect_rust_node(node: Node<'_>, source: &str, metrics: &mut AstMetrics) {
    match node.kind() {
        "macro_invocation" => {
            let Some(mac) = node.child_by_field_name("macro") else {
                return;
            };
            let mac_path = compact_text(mac, source);
            let tail = mac_path.rsplit("::").next().unwrap_or("");
            if !matches!(
                tail,
                "assert"
                    | "assert_eq"
                    | "assert_ne"
                    | "debug_assert"
                    | "debug_assert_eq"
                    | "debug_assert_ne"
                    | "assert_matches"
            ) {
                return;
            }
            let inner = extract_macro_token_tree_inner(node, source);
            let tautology = (matches!(tail, "assert" | "debug_assert") && inner == "true")
                || (matches!(tail, "assert_eq" | "debug_assert_eq")
                    && is_identical_rust_literal_pair(inner));
            if tautology {
                let label = format!("{tail}!(const)");
                metrics
                    .tautological_sites
                    .push(make_site(node, source, &label));
            } else {
                metrics.assertion_count = metrics.assertion_count.saturating_add(1);
            }
        }
        "attribute_item" => {
            let mut walk = node.walk();
            let is_ignore = node.named_children(&mut walk).any(|child| {
                child.kind() == "attribute"
                    && first_non_extra_named_child(child)
                        .is_some_and(|path| compact_text(path, source) == "ignore")
            });
            if is_ignore {
                metrics
                    .skip_or_focus_sites
                    .push(make_site(node, source, "#[ignore]"));
            }
        }
        "let_declaration" => {
            if let (Some(pat), Some(val)) = (
                node.child_by_field_name("pattern"),
                node.child_by_field_name("value"),
            ) && node_text(pat, source).trim() == "_"
                && val.kind() == "call_expression"
                && val
                    .child_by_field_name("function")
                    .is_some_and(|func| compact_text(func, source).ends_with("catch_unwind"))
            {
                metrics
                    .empty_catch_sites
                    .push(make_site(node, source, "let _ = catch_unwind"));
            }
        }
        "call_expression" => {
            let Some(func) = node.child_by_field_name("function") else {
                return;
            };
            let path = compact_text(func, source);
            if matches!(
                path.trim_start_matches("::"),
                "std::process::exit" | "process::exit" | "exit" | "libc::exit" | "libc::_exit"
            ) && collect_call_args(node.child_by_field_name("arguments"))
                .first()
                .is_some_and(|arg| is_rust_zero_int(*arg, source))
            {
                metrics
                    .zero_exit_sites
                    .push(make_site(node, source, "process::exit(0)"));
            }
        }
        _ => {}
    }
}

fn extract_macro_token_tree_inner<'s>(macro_node: Node<'_>, source: &'s str) -> &'s str {
    let mut walk = macro_node.walk();
    macro_node
        .named_children(&mut walk)
        .find(|child| child.kind() == "token_tree")
        .map(|tree| node_text(tree, source).trim())
        .and_then(|raw| raw.get(1..raw.len().saturating_sub(1)))
        .map_or("", str::trim)
}

fn is_identical_rust_literal_pair(inner: &str) -> bool {
    let mut parts = inner.split(',').map(str::trim);
    let (Some(lhs), Some(rhs)) = (parts.next(), parts.next()) else {
        return false;
    };
    if parts.any(|rest| !rest.is_empty()) {
        return false;
    }
    let is_const = matches!(lhs, "true" | "false" | "()")
        || (lhs.len() >= 2 && lhs.starts_with('"') && lhs.ends_with('"'))
        || (!lhs.is_empty() && lhs.chars().all(|c| c.is_ascii_digit() || c == '_'));
    is_const && lhs == rhs
}

fn is_rust_zero_int(node: Node<'_>, source: &str) -> bool {
    if node.kind() != "integer_literal" {
        return false;
    }
    let mut raw = node_text(node, source).trim();
    for suffix in [
        "i128", "u128", "isize", "usize", "i64", "u64", "i32", "u32", "i16", "u16", "i8", "u8",
    ] {
        if let Some(stripped) = raw.strip_suffix(suffix) {
            raw = stripped;
            break;
        }
    }
    matches!(
        raw.replace('_', "").as_str(),
        "0" | "0x0" | "0X0" | "0b0" | "0B0" | "0o0" | "0O0"
    )
}

// ------------------------- shared -------------------------

fn node_text<'s>(node: Node<'_>, source: &'s str) -> &'s str {
    source.get(node.byte_range()).unwrap_or("")
}

fn compact_text(node: Node<'_>, source: &str) -> String {
    node_text(node, source)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

fn first_non_extra_named_child(node: Node<'_>) -> Option<Node<'_>> {
    let mut walk = node.walk();
    node.named_children(&mut walk).find(|c| !c.is_extra())
}

fn collect_call_args(args: Option<Node<'_>>) -> Vec<Node<'_>> {
    let Some(args) = args else {
        return Vec::new();
    };
    let mut walk = args.walk();
    args.named_children(&mut walk)
        .filter(|c| !c.is_extra())
        .collect()
}

fn count_executable_block_stmts(block: Node<'_>) -> usize {
    let mut walk = block.walk();
    block
        .named_children(&mut walk)
        .filter(|c| !c.is_extra() && c.kind() != "empty_statement")
        .count()
}

fn make_site(node: Node<'_>, source: &str, detail: &str) -> SourceSite {
    let pos = node.start_position();
    let collapsed = node_text(node, source)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    SourceSite {
        line: u32::try_from(pos.row).unwrap_or(u32::MAX).saturating_add(1),
        column: u32::try_from(pos.column)
            .unwrap_or(u32::MAX)
            .saturating_add(1),
        detail: truncate_utf8(detail, 48).to_string(),
        fingerprint: format!("{detail}|{}", truncate_utf8(&collapsed, FINGERPRINT_BYTES)),
    }
}

pub(crate) fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if max_bytes >= s.len() {
        return s;
    }
    let mut idx = max_bytes;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    &s[..idx]
}
