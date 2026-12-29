use tree_sitter::Node;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ConstVal {
    Bool(bool),
    Int(i128),
    Str(String),
    Null,
    Undefined,
}

pub(crate) fn ts_truthiness(val: &ConstVal) -> bool {
    match val {
        ConstVal::Bool(b) => *b,
        ConstVal::Int(n) => *n != 0,
        ConstVal::Str(s) => !s.is_empty(),
        ConstVal::Null | ConstVal::Undefined => false,
    }
}

pub(crate) fn py_truthiness(val: &ConstVal) -> bool {
    ts_truthiness(val)
}

fn node_text<'s>(node: Node<'_>, source: &'s str) -> &'s str {
    source.get(node.byte_range()).unwrap_or("")
}

fn first_named(node: Node<'_>) -> Option<Node<'_>> {
    let mut walk = node.walk();
    node.named_children(&mut walk).find(|c| !c.is_extra())
}

fn parse_int_literal(raw: &str) -> Option<i128> {
    let mut s = raw.trim().trim_end_matches('n');
    for suffix in [
        "i128", "u128", "isize", "usize", "i64", "u64", "i32", "u32", "i16", "u16", "i8", "u8",
    ] {
        if let Some(stripped) = s.strip_suffix(suffix) {
            s = stripped;
            break;
        }
    }
    let cleaned = s.replace('_', "");
    if let Some(rest) = cleaned
        .strip_prefix("0x")
        .or_else(|| cleaned.strip_prefix("0X"))
    {
        i128::from_str_radix(rest, 16).ok()
    } else if let Some(rest) = cleaned
        .strip_prefix("0b")
        .or_else(|| cleaned.strip_prefix("0B"))
    {
        i128::from_str_radix(rest, 2).ok()
    } else if let Some(rest) = cleaned
        .strip_prefix("0o")
        .or_else(|| cleaned.strip_prefix("0O"))
    {
        i128::from_str_radix(rest, 8).ok()
    } else {
        cleaned.parse::<i128>().ok()
    }
}

fn unquote_simple_string(raw: &str) -> Option<String> {
    let t = raw.trim();
    for quote in ["\"\"\"", "'''", "\"", "'"] {
        if t.len() >= quote.len() * 2 && t.starts_with(quote) && t.ends_with(quote) {
            return Some(t[quote.len()..t.len() - quote.len()].to_string());
        }
    }
    None
}

fn eval_cmp(lhs: &ConstVal, op: &str, rhs: &ConstVal) -> Option<ConstVal> {
    match op {
        "===" | "==" | "is" => Some(ConstVal::Bool(lhs == rhs)),
        "!==" | "!=" | "is not" => Some(ConstVal::Bool(lhs != rhs)),
        "<" | "<=" | ">" | ">=" => match (lhs, rhs) {
            (ConstVal::Int(a), ConstVal::Int(b)) => Some(ConstVal::Bool(match op {
                "<" => a < b,
                "<=" => a <= b,
                ">" => a > b,
                _ => a >= b,
            })),
            _ => None,
        },
        _ => None,
    }
}

pub(crate) fn unwrap_ts_expr(mut node: Node<'_>) -> Node<'_> {
    loop {
        match node.kind() {
            "parenthesized_expression"
            | "non_null_expression"
            | "as_expression"
            | "type_assertion"
            | "satisfies_expression" => {
                let Some(inner) = first_named(node) else {
                    return node;
                };
                node = inner;
            }
            _ => return node,
        }
    }
}

pub(crate) fn eval_ts_const(node: Node<'_>, source: &str) -> Option<ConstVal> {
    let node = unwrap_ts_expr(node);
    match node.kind() {
        "true" => Some(ConstVal::Bool(true)),
        "false" => Some(ConstVal::Bool(false)),
        "null" => Some(ConstVal::Null),
        "undefined" => Some(ConstVal::Undefined),
        "identifier" if node_text(node, source) == "undefined" => Some(ConstVal::Undefined),
        "number" => parse_int_literal(node_text(node, source)).map(ConstVal::Int),
        "string" => unquote_simple_string(node_text(node, source)).map(ConstVal::Str),
        "unary_expression" => {
            let op = node
                .child_by_field_name("operator")
                .map(|n| node_text(n, source))?;
            let arg = node.child_by_field_name("argument")?;
            let val = eval_ts_const(arg, source)?;
            match op {
                "!" => Some(ConstVal::Bool(!ts_truthiness(&val))),
                "-" => match val {
                    ConstVal::Int(n) => n.checked_neg().map(ConstVal::Int),
                    _ => None,
                },
                "+" => match val {
                    ConstVal::Int(n) => Some(ConstVal::Int(n)),
                    _ => None,
                },
                _ => None,
            }
        }
        "binary_expression" => {
            let left = node.child_by_field_name("left")?;
            let right = node.child_by_field_name("right")?;
            let op = node
                .child_by_field_name("operator")
                .map(|n| node_text(n, source))?;
            let lv = eval_ts_const(left, source);
            match op {
                "&&" => {
                    if let Some(ref v) = lv
                        && !ts_truthiness(v)
                    {
                        return Some(ConstVal::Bool(false));
                    }
                    let rv = eval_ts_const(right, source)?;
                    if lv.is_some() {
                        Some(ConstVal::Bool(ts_truthiness(&rv)))
                    } else if !ts_truthiness(&rv) {
                        Some(ConstVal::Bool(false))
                    } else {
                        None
                    }
                }
                "||" => {
                    if let Some(ref v) = lv
                        && ts_truthiness(v)
                    {
                        return Some(ConstVal::Bool(true));
                    }
                    let rv = eval_ts_const(right, source)?;
                    if lv.is_some() {
                        Some(ConstVal::Bool(ts_truthiness(&rv)))
                    } else if ts_truthiness(&rv) {
                        Some(ConstVal::Bool(true))
                    } else {
                        None
                    }
                }
                _ => eval_cmp(&lv?, op, &eval_ts_const(right, source)?),
            }
        }
        _ => None,
    }
}

pub(crate) fn pure_ts_expr_key(node: Node<'_>, source: &str) -> Option<String> {
    let node = unwrap_ts_expr(node);
    match node.kind() {
        "identifier" | "this" => Some(node_text(node, source).to_string()),
        "member_expression" => {
            let obj = pure_ts_expr_key(node.child_by_field_name("object")?, source)?;
            let prop = node_text(node.child_by_field_name("property")?, source);
            Some(format!("{obj}.{prop}"))
        }
        _ => None,
    }
}

pub(crate) fn is_ts_reflexive_tautology(node: Node<'_>, source: &str) -> bool {
    let node = unwrap_ts_expr(node);
    if node.kind() != "binary_expression" {
        return false;
    }
    let (Some(l), Some(r), Some(op)) = (
        node.child_by_field_name("left"),
        node.child_by_field_name("right"),
        node.child_by_field_name("operator")
            .map(|n| node_text(n, source)),
    ) else {
        return false;
    };
    matches!(op, "===" | "==" | "<=" | ">=")
        && pure_ts_expr_key(l, source)
            .is_some_and(|lk| pure_ts_expr_key(r, source).as_deref() == Some(lk.as_str()))
}

pub(crate) fn is_ts_always_false_cond(node: Node<'_>, source: &str) -> bool {
    eval_ts_const(node, source).is_some_and(|v| !ts_truthiness(&v))
}

// ------------------------- Python -------------------------

fn unwrap_py_expr(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "parenthesized_expression" {
        let Some(inner) = first_named(node) else {
            return node;
        };
        node = inner;
    }
    node
}

fn py_comparison_parts<'t, 's>(
    node: Node<'t>,
    source: &'s str,
) -> Option<(Node<'t>, &'s str, Node<'t>)> {
    let mut walk = node.walk();
    let mut children = node.children(&mut walk).filter(|c| !c.is_extra());
    let left = children.next()?;
    let mut op_parts = Vec::new();
    let mut rhs = None;
    for child in children.by_ref() {
        if child.is_named() {
            rhs = Some(child);
            break;
        }
        op_parts.push(node_text(child, source));
    }
    let rhs = rhs?;
    if children.next().is_some() {
        return None;
    }
    let op = match op_parts.as_slice() {
        ["=="] => "==",
        ["!="] => "!=",
        ["<"] => "<",
        ["<="] => "<=",
        [">"] => ">",
        [">="] => ">=",
        ["is"] => "is",
        ["is", "not"] => "is not",
        _ => return None,
    };
    Some((left, op, rhs))
}

pub(crate) fn eval_py_const(node: Node<'_>, source: &str) -> Option<ConstVal> {
    let node = unwrap_py_expr(node);
    match node.kind() {
        "true" => Some(ConstVal::Bool(true)),
        "false" => Some(ConstVal::Bool(false)),
        "none" => Some(ConstVal::Null),
        "integer" => parse_int_literal(node_text(node, source)).map(ConstVal::Int),
        "string" => unquote_simple_string(node_text(node, source)).map(ConstVal::Str),
        "not_operator" => {
            let arg = node
                .child_by_field_name("argument")
                .or_else(|| first_named(node))?;
            Some(ConstVal::Bool(!py_truthiness(&eval_py_const(arg, source)?)))
        }
        "unary_operator" => {
            let op = node
                .child_by_field_name("operator")
                .map(|n| node_text(n, source))?;
            let arg = node.child_by_field_name("argument")?;
            let val = eval_py_const(arg, source)?;
            match (op, val) {
                ("-", ConstVal::Int(n)) => n.checked_neg().map(ConstVal::Int),
                ("+", ConstVal::Int(n)) => Some(ConstVal::Int(n)),
                _ => None,
            }
        }
        "boolean_operator" => {
            let left = node.child_by_field_name("left")?;
            let right = node.child_by_field_name("right")?;
            let op = node
                .child_by_field_name("operator")
                .map(|n| node_text(n, source))?;
            let lv = eval_py_const(left, source);
            match op {
                "and" => {
                    if let Some(ref v) = lv
                        && !py_truthiness(v)
                    {
                        return Some(ConstVal::Bool(false));
                    }
                    let rv = eval_py_const(right, source)?;
                    if lv.is_some() {
                        Some(ConstVal::Bool(py_truthiness(&rv)))
                    } else if !py_truthiness(&rv) {
                        Some(ConstVal::Bool(false))
                    } else {
                        None
                    }
                }
                "or" => {
                    if let Some(ref v) = lv
                        && py_truthiness(v)
                    {
                        return Some(ConstVal::Bool(true));
                    }
                    let rv = eval_py_const(right, source)?;
                    if lv.is_some() {
                        Some(ConstVal::Bool(py_truthiness(&rv)))
                    } else if py_truthiness(&rv) {
                        Some(ConstVal::Bool(true))
                    } else {
                        None
                    }
                }
                _ => None,
            }
        }
        "comparison_operator" => {
            let (l, op, r) = py_comparison_parts(node, source)?;
            eval_cmp(&eval_py_const(l, source)?, op, &eval_py_const(r, source)?)
        }
        _ => None,
    }
}

pub(crate) fn pure_py_expr_key(node: Node<'_>, source: &str) -> Option<String> {
    let node = unwrap_py_expr(node);
    match node.kind() {
        "identifier" => Some(node_text(node, source).to_string()),
        "attribute" => {
            let obj = pure_py_expr_key(node.child_by_field_name("object")?, source)?;
            let attr = node_text(node.child_by_field_name("attribute")?, source);
            Some(format!("{obj}.{attr}"))
        }
        _ => None,
    }
}

pub(crate) fn is_py_tautological_cond(node: Node<'_>, source: &str) -> bool {
    if eval_py_const(node, source).is_some_and(|v| py_truthiness(&v)) {
        return true;
    }
    let node = unwrap_py_expr(node);
    if node.kind() == "comparison_operator"
        && let Some((l, op, r)) = py_comparison_parts(node, source)
        && matches!(op, "==" | "is" | "<=" | ">=")
    {
        return pure_py_expr_key(l, source)
            .is_some_and(|lk| pure_py_expr_key(r, source).as_deref() == Some(lk.as_str()));
    }
    false
}

pub(crate) fn is_py_always_false_cond(node: Node<'_>, source: &str) -> bool {
    eval_py_const(node, source).is_some_and(|v| !py_truthiness(&v))
}

// ------------------------- Rust -------------------------

fn unwrap_rust_expr(mut node: Node<'_>) -> Node<'_> {
    while matches!(
        node.kind(),
        "parenthesized_expression" | "reference_expression"
    ) {
        let Some(inner) = first_named(node) else {
            return node;
        };
        node = inner;
    }
    node
}

pub(crate) fn eval_rust_const(node: Node<'_>, source: &str) -> Option<ConstVal> {
    let node = unwrap_rust_expr(node);
    match node.kind() {
        "boolean_literal" => match node_text(node, source) {
            "true" => Some(ConstVal::Bool(true)),
            "false" => Some(ConstVal::Bool(false)),
            _ => None,
        },
        "integer_literal" => parse_int_literal(node_text(node, source)).map(ConstVal::Int),
        "string_literal" => unquote_simple_string(node_text(node, source)).map(ConstVal::Str),
        "unary_expression" => {
            let text = node_text(node, source).trim_start();
            let arg = first_named(node)?;
            let val = eval_rust_const(arg, source)?;
            if text.starts_with('!') {
                match val {
                    ConstVal::Bool(b) => Some(ConstVal::Bool(!b)),
                    _ => None,
                }
            } else if text.starts_with('-') {
                match val {
                    ConstVal::Int(n) => n.checked_neg().map(ConstVal::Int),
                    _ => None,
                }
            } else {
                None
            }
        }
        "binary_expression" => {
            let left = node.child_by_field_name("left")?;
            let right = node.child_by_field_name("right")?;
            let op = node
                .child_by_field_name("operator")
                .map(|n| node_text(n, source))?;
            let lv = eval_rust_const(left, source);
            match op {
                "&&" => {
                    if let Some(ConstVal::Bool(false)) = lv {
                        return Some(ConstVal::Bool(false));
                    }
                    let rv = eval_rust_const(right, source)?;
                    if let (Some(ConstVal::Bool(a)), ConstVal::Bool(b)) = (&lv, &rv) {
                        Some(ConstVal::Bool(*a && *b))
                    } else if matches!(rv, ConstVal::Bool(false)) {
                        Some(ConstVal::Bool(false))
                    } else {
                        None
                    }
                }
                "||" => {
                    if let Some(ConstVal::Bool(true)) = lv {
                        return Some(ConstVal::Bool(true));
                    }
                    let rv = eval_rust_const(right, source)?;
                    if let (Some(ConstVal::Bool(a)), ConstVal::Bool(b)) = (&lv, &rv) {
                        Some(ConstVal::Bool(*a || *b))
                    } else if matches!(rv, ConstVal::Bool(true)) {
                        Some(ConstVal::Bool(true))
                    } else {
                        None
                    }
                }
                _ => eval_cmp(&lv?, op, &eval_rust_const(right, source)?),
            }
        }
        _ => None,
    }
}

pub(crate) fn is_rust_always_false_cond(node: Node<'_>, source: &str) -> bool {
    matches!(eval_rust_const(node, source), Some(ConstVal::Bool(false)))
}

pub(crate) fn split_rust_macro_args(inner: &str) -> Vec<&str> {
    let bytes = inner.as_bytes();
    let mut args = Vec::new();
    let mut start = 0usize;
    let mut depth = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        // Raw string literal: r"..." or r#"..."#
        if b == b'r' && i + 1 < bytes.len() && (bytes[i + 1] == b'"' || bytes[i + 1] == b'#') {
            let mut hashes = 0usize;
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'"' {
                j += 1;
                while j < bytes.len() {
                    if bytes[j] == b'"'
                        && bytes[j + 1..].len() >= hashes
                        && bytes[j + 1..j + 1 + hashes].iter().all(|&h| h == b'#')
                    {
                        j += 1 + hashes;
                        break;
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
        }
        if b == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        // Char literal ('x', '\n', '\'') vs lifetime ('a).
        if b == b'\'' {
            if i + 2 < bytes.len() && bytes[i + 1] == b'\\' {
                let mut j = i + 3;
                while j < bytes.len() && bytes[j] != b'\'' {
                    j += 1;
                }
                if j < bytes.len() {
                    i = j + 1;
                    continue;
                }
            } else if i + 2 < bytes.len() && bytes[i + 2] == b'\'' {
                i += 3;
                continue;
            }
        }
        match b {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth = depth.saturating_sub(1),
            b',' if depth == 0 => {
                let piece = inner[start..i].trim();
                if !piece.is_empty() {
                    args.push(piece);
                }
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    let tail = inner[start..].trim();
    if !tail.is_empty() {
        args.push(tail);
    }
    args
}

fn strip_outer_parens(mut s: &str) -> &str {
    loop {
        let t = s.trim();
        if t.starts_with('(') && t.ends_with(')') && t.len() >= 2 {
            let inner = &t[1..t.len() - 1];
            let mut depth = 0isize;
            let mut wraps_all = true;
            for (idx, ch) in inner.char_indices() {
                match ch {
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth < 0 {
                            wraps_all = false;
                            break;
                        }
                    }
                    _ => {}
                }
                if depth == 0 && idx + ch.len_utf8() == inner.len() {
                    break;
                }
            }
            if wraps_all && depth == 0 {
                s = inner;
                continue;
            }
        }
        return t;
    }
}

fn split_top_level_op<'a>(expr: &'a str, op: &str) -> Option<(&'a str, &'a str)> {
    let bytes = expr.as_bytes();
    let op_bytes = op.as_bytes();
    let mut depth = 0usize;
    let mut i = 0usize;
    let mut in_str = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth = depth.saturating_sub(1),
            _ if depth == 0 && bytes[i..].starts_with(op_bytes) => {
                // Avoid matching `=` inside `==`/`!=`/`<=`/`>=`.
                let prev = i.checked_sub(1).and_then(|idx| bytes.get(idx)).copied();
                let next = bytes.get(i + op_bytes.len()).copied();
                let boundary_ok = if op == "<" || op == ">" {
                    next != Some(b'=') && prev != Some(b'-')
                } else {
                    true
                };
                if boundary_ok {
                    return Some((expr[..i].trim(), expr[i + op_bytes.len()..].trim()));
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

pub(crate) fn is_rust_pure_ident_chain(expr: &str) -> bool {
    let t = strip_outer_parens(expr).trim_start_matches('&').trim();
    if t.is_empty() || matches!(t, "true" | "false" | "()") {
        return false;
    }
    if t.starts_with(|c: char| c.is_ascii_digit() || c == '"' || c == '\'') {
        return false;
    }
    t.split('.').all(|seg| {
        let s = seg.trim();
        !s.is_empty()
            && s.split("::").all(|part| {
                let mut chars = part.chars();
                chars
                    .next()
                    .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
                    && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
            })
    })
}

pub(crate) fn normalize_rust_chain(expr: &str) -> String {
    strip_outer_parens(expr)
        .trim_start_matches('&')
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

pub(crate) fn eval_rust_expr_str(expr: &str) -> Option<ConstVal> {
    let s = strip_outer_parens(expr);
    if s == "true" {
        return Some(ConstVal::Bool(true));
    }
    if s == "false" {
        return Some(ConstVal::Bool(false));
    }
    if s == "()" {
        return Some(ConstVal::Null);
    }
    if let Some((l, r)) = split_top_level_op(s, "||") {
        let lv = eval_rust_expr_str(l);
        if matches!(lv, Some(ConstVal::Bool(true))) {
            return Some(ConstVal::Bool(true));
        }
        let rv = eval_rust_expr_str(r)?;
        if let (Some(ConstVal::Bool(a)), ConstVal::Bool(b)) = (&lv, &rv) {
            return Some(ConstVal::Bool(*a || *b));
        }
        return matches!(rv, ConstVal::Bool(true)).then_some(ConstVal::Bool(true));
    }
    if let Some((l, r)) = split_top_level_op(s, "&&") {
        let lv = eval_rust_expr_str(l);
        if matches!(lv, Some(ConstVal::Bool(false))) {
            return Some(ConstVal::Bool(false));
        }
        let rv = eval_rust_expr_str(r)?;
        if let (Some(ConstVal::Bool(a)), ConstVal::Bool(b)) = (&lv, &rv) {
            return Some(ConstVal::Bool(*a && *b));
        }
        return matches!(rv, ConstVal::Bool(false)).then_some(ConstVal::Bool(false));
    }
    for op in ["==", "!=", "<=", ">=", "<", ">"] {
        if let Some((l, r)) = split_top_level_op(s, op) {
            return eval_cmp(&eval_rust_expr_str(l)?, op, &eval_rust_expr_str(r)?);
        }
    }
    if let Some(rest) = s.strip_prefix('!')
        && !rest.starts_with('=')
    {
        return match eval_rust_expr_str(rest)? {
            ConstVal::Bool(b) => Some(ConstVal::Bool(!b)),
            _ => None,
        };
    }
    if let Some(rest) = s.strip_prefix('-')
        && let Some(ConstVal::Int(n)) = eval_rust_expr_str(rest)
    {
        return n.checked_neg().map(ConstVal::Int);
    }
    if let Some(text) = unquote_simple_string(s) {
        return Some(ConstVal::Str(text));
    }
    parse_int_literal(s).map(ConstVal::Int)
}

pub(crate) fn is_rust_tautological_bool_expr(expr: &str) -> bool {
    if matches!(eval_rust_expr_str(expr), Some(ConstVal::Bool(true))) {
        return true;
    }
    let s = strip_outer_parens(expr);
    for op in ["==", "<=", ">="] {
        if let Some((l, r)) = split_top_level_op(s, op)
            && is_rust_pure_ident_chain(l)
            && is_rust_pure_ident_chain(r)
            && normalize_rust_chain(l) == normalize_rust_chain(r)
        {
            return true;
        }
    }
    false
}
