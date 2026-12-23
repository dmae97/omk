//! Provider retry delay, backoff, and error classification matching the Node oracle.
//!
//! Adapted in part from 1jehuang/jcode (`crates/jcode-provider-core/src/retry_after.rs`,
//! commit `8bbcecc41f737e137d658e95a40678bb45be529e`, MIT License,
//! Copyright (c) 2025 Jeremy Huang) and aligned byte-for-byte with OMK's Node oracle
//! (`packages/ai/src/utils/{provider-retry-delay,provider-retry,retry-backoff,retry,status-code}.ts`).

pub const DEFAULT_MAX_RETRY_DELAY_MS: f64 = 60_000.0;
pub const DEFAULT_RETRY_BASE_DELAY_MS: f64 = 2_000.0;
pub const MAX_RETRY_TIMER_MS: f64 = 2_147_483_647.0;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

const RETRYABLE_STATUS_CODES: [u16; 13] = [
    429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527,
];

pub fn validate_provider_retry_options(
    max_retries: i64,
    max_retry_delay_ms: Option<f64>,
) -> Result<(), String> {
    if !(0..=MAX_SAFE_INTEGER).contains(&max_retries) {
        return Err("maxRetries must be a non-negative safe integer".to_owned());
    }
    if let Some(cap) = max_retry_delay_ms
        && (!cap.is_finite() || cap < 0.0)
    {
        return Err(
            "maxRetryDelayMs must be finite and non-negative; zero disables the server-delay cap"
                .to_owned(),
        );
    }
    Ok(())
}

pub fn is_retryable_provider_error(status: Option<u16>, x_should_retry: Option<&str>) -> bool {
    match x_should_retry {
        Some("true") => return true,
        Some("false") => return false,
        _ => {}
    }
    match status {
        None => true,
        Some(408 | 409 | 429) => true,
        Some(code) => code >= 500,
    }
}

pub fn compute_provider_retry_delay(
    headers: &[(&str, &str)],
    retry_index: i64,
    max_retry_delay_ms: Option<f64>,
    provider_error_message: &str,
    now_ms: f64,
    random_value: f64,
) -> Result<f64, String> {
    if !(0..=MAX_SAFE_INTEGER).contains(&retry_index) {
        return Err("Invalid retryIndex".to_owned());
    }
    if !now_ms.is_finite() {
        return Err("Invalid wall clock".to_owned());
    }
    if !random_value.is_finite() || !(0.0..1.0).contains(&random_value) {
        return Err("Invalid jitter draw".to_owned());
    }
    validate_provider_retry_options(0, max_retry_delay_ms)?;

    let mut server_delay = parse_decimal(header_value(headers, "retry-after-ms"));
    if server_delay.is_none()
        && let Some(raw) = header_value(headers, "retry-after").map(str::trim)
    {
        if let Some(seconds) = parse_decimal(Some(raw)) {
            let ms = seconds * 1_000.0;
            if ms.is_finite() {
                server_delay = Some(ms);
            }
        } else if let Some(date_ms) = parse_http_date_ms(raw) {
            let diff = date_ms - now_ms;
            if diff.is_finite() {
                server_delay = Some(diff.max(0.0));
            }
        }
    }

    if let Some(delay) = server_delay {
        let cap = max_retry_delay_ms.unwrap_or(DEFAULT_MAX_RETRY_DELAY_MS);
        if cap > 0.0 && delay > cap {
            let delay_s = (delay / 1_000.0).ceil();
            let cap_s = (cap / 1_000.0).ceil();
            return Err(format!(
                "Server requested {delay_s}s retry delay (max: {cap_s}s). {provider_error_message}"
            ));
        }
        return Ok(delay);
    }

    let exp = 500.0 * 2.0_f64.powi(retry_index.min(4) as i32);
    Ok(exp.min(8_000.0) * (1.0 - random_value * 0.25))
}

pub fn retry_backoff_delay_ms(base_delay_ms: f64, attempt: f64) -> f64 {
    let base = if base_delay_ms >= 0.0 {
        base_delay_ms.min(MAX_RETRY_TIMER_MS)
    } else {
        DEFAULT_RETRY_BASE_DELAY_MS
    };
    if base == 0.0 {
        return 0.0;
    }
    let delay = base * 2.0_f64.powf(attempt - 1.0);
    if delay <= MAX_RETRY_TIMER_MS {
        delay
    } else {
        MAX_RETRY_TIMER_MS
    }
}

pub fn is_retryable_assistant_error(stop_reason: &str, error_message: Option<&str>) -> bool {
    if stop_reason != "error" {
        return false;
    }
    let Some(message) = error_message.filter(|s| !s.is_empty()) else {
        return false;
    };
    let lower = message.to_ascii_lowercase();
    if is_non_retryable_limit_error(&lower) {
        return false;
    }
    is_retryable_pattern(&lower) || has_status_code_like(&lower, &RETRYABLE_STATUS_CODES)
}

fn header_value<'a>(headers: &'a [(&'a str, &'a str)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| *v)
}

fn parse_decimal(raw: Option<&str>) -> Option<f64> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut seen_dot = false;
    let mut seen_digit = false;
    for byte in trimmed.bytes() {
        if byte.is_ascii_digit() {
            seen_digit = true;
        } else if byte == b'.' && !seen_dot {
            seen_dot = true;
        } else {
            return None;
        }
    }
    if !seen_digit {
        return None;
    }
    let value = trimmed.parse::<f64>().ok()?;
    (value.is_finite() && value >= 0.0).then_some(value)
}

fn parse_http_date_ms(raw: &str) -> Option<f64> {
    let bytes = raw.as_bytes();
    let mut lead_letters = 0usize;
    while lead_letters < bytes.len() && bytes[lead_letters].is_ascii_alphabetic() {
        lead_letters += 1;
    }
    if !(3..=9).contains(&lead_letters) {
        return None;
    }
    let mut rest = lead_letters;
    if rest < bytes.len() && bytes[rest] == b',' {
        rest += 1;
    }
    if rest >= bytes.len() || !bytes[rest].is_ascii_whitespace() {
        return None;
    }
    let parts: Vec<&str> = raw.split_ascii_whitespace().collect();
    let (day, month, year, hms) = match parts.as_slice() {
        // IMF-fixdate: "Mon, 21 Dec 2026 00:00:12 GMT"
        [_wk, day_s, mon_s, year_s, hms_s, "GMT"] if year_s.len() == 4 => (
            parse_ascii_u32(day_s)?,
            parse_month(mon_s)?,
            parse_ascii_u32(year_s)? as i64,
            *hms_s,
        ),
        // RFC 850: "Monday, 21-Dec-26 00:00:05 GMT"
        [_wk, dmy, hms_s, "GMT"] => {
            let mut segs = dmy.split('-');
            let day_s = segs.next()?;
            let mon_s = segs.next()?;
            let year_s = segs.next()?;
            if segs.next().is_some() || year_s.len() != 2 {
                return None;
            }
            let yy = parse_ascii_u32(year_s)? as i64;
            let year = if yy <= 49 { 2000 + yy } else { 1900 + yy };
            (parse_ascii_u32(day_s)?, parse_month(mon_s)?, year, *hms_s)
        }
        // asctime: "Mon Dec 21 00:00:07 2026" (UTC by RFC 7231)
        [_wk, mon_s, day_s, hms_s, year_s] if year_s.len() == 4 => (
            parse_ascii_u32(day_s)?,
            parse_month(mon_s)?,
            parse_ascii_u32(year_s)? as i64,
            *hms_s,
        ),
        _ => return None,
    };
    let (hour, minute, second) = parse_hms(hms)?;
    if !(1..=days_in_month(year, month)).contains(&day) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + i64::from(hour) * 3_600 + i64::from(minute) * 60 + i64::from(second);
    Some((secs as f64) * 1_000.0)
}

fn parse_ascii_u32(raw: &str) -> Option<u32> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u32>().ok()
}

fn parse_hms(raw: &str) -> Option<(u32, u32, u32)> {
    let mut segs = raw.split(':');
    let h = parse_ascii_u32(segs.next()?)?;
    let m = parse_ascii_u32(segs.next()?)?;
    let s = parse_ascii_u32(segs.next()?)?;
    if segs.next().is_some() || h > 23 || m > 59 || s > 59 {
        return None;
    }
    Some((h, m, s))
}

fn parse_month(raw: &str) -> Option<u32> {
    match raw.to_ascii_lowercase().as_str() {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn days_in_month(year: i64, month: u32) -> u32 {
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    }
}

// Howard Hinnant's civil-to-days algorithm (public domain).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn is_non_retryable_limit_error(lower: &str) -> bool {
    const LITERALS: [&str; 14] = [
        "gousagelimiterror",
        "freeusagelimiterror",
        "monthly usage limit reached",
        "available balance",
        "insufficient_quota",
        "insufficient_balance",
        "insufficient balance",
        "insufficient_credits",
        "insufficient credits",
        "free_tier_requires_payment",
        "model_requires_payment",
        "model_requires_purchase",
        "promo_byok_only",
        "no available platform credits",
    ];
    if LITERALS.iter().any(|needle| lower.contains(needle)) {
        return true;
    }
    if lower.contains("out of budget")
        || lower.contains("quota exceeded")
        || lower.contains("billing")
        || contains_free_limit(lower)
        || contains_quota_exhaust(lower)
    {
        return true;
    }
    false
}

fn contains_free_limit(lower: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = lower[from..].find("free") {
        let start = from + pos + 4;
        let rest = &lower[start..];
        let after_sep = if matches!(rest.as_bytes().first(), Some(b'_' | b' ' | b'-')) {
            &rest[1..]
        } else {
            rest
        };
        if after_sep.starts_with("limit") {
            return true;
        }
        from = start;
    }
    false
}

fn contains_quota_exhaust(lower: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = lower[from..].find("quota") {
        let start = from + pos + 5;
        let after = &lower[start..];
        if !after
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_whitespace())
        {
            from = start;
            continue;
        }
        let trimmed = after.trim_start_matches(|c: char| c.is_ascii_whitespace());
        let tail = trimmed
            .strip_prefix("has been")
            .or_else(|| trimmed.strip_prefix("was"))
            .or_else(|| trimmed.strip_prefix("is"))
            .and_then(|s| {
                s.bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_whitespace())
                    .then(|| s.trim_start_matches(|c: char| c.is_ascii_whitespace()))
            })
            .unwrap_or(trimmed);
        if tail.starts_with("exhaust") {
            return true;
        }
        from = start;
    }
    false
}

fn is_retryable_pattern(lower: &str) -> bool {
    const LITERALS: [&str; 22] = [
        "overloaded",
        "too many requests",
        "gateway request failed",
        "gateway overloaded",
        "gateway draining",
        "provider stream failed",
        "all routes failed",
        "other side closed",
        "fetch failed",
        "getaddrinfo",
        "enotfound",
        "eai_again",
        "reset before headers",
        "socket hang up",
        "socket connection was closed",
        "timeout",
        "terminated",
        "ended without",
        "stream ended before message_stop",
        "stream ended before a terminal response event",
        "http2 request did not get a response",
        "retry delay",
    ];
    if LITERALS.iter().any(|needle| lower.contains(needle)) {
        return true;
    }
    if lower.contains("you can retry your request")
        || lower.contains("try your request again")
        || lower.contains("please retry your request")
        || lower.contains("resourceexhausted")
        || contains_timed_out(lower)
    {
        return true;
    }
    contains_opt_sep_pair(lower, "rate", "limit")
        || contains_opt_sep_pair(lower, "service", "unavailable")
        || contains_opt_sep_pair(lower, "server", "error")
        || contains_opt_sep_pair(lower, "internal", "error")
        || contains_opt_sep_pair(lower, "network", "error")
        || contains_opt_sep_pair(lower, "connection", "error")
        || contains_opt_sep_pair(lower, "connection", "refused")
        || contains_opt_sep_pair(lower, "connection", "lost")
        || contains_opt_sep_pair(lower, "upstream", "connect")
        || contains_opt_sep_pair(lower, "websocket", "closed")
        || contains_opt_sep_pair(lower, "websocket", "error")
        || contains_provider_returned_error(lower)
}

fn contains_timed_out(lower: &str) -> bool {
    lower.contains("time out") || lower.contains("timed out")
}

fn contains_opt_sep_pair(lower: &str, left: &str, right: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = lower[from..].find(left) {
        let after = from + pos + left.len();
        let rest = &lower[after..];
        if rest.starts_with(right) {
            return true;
        }
        if let Some(ch) = rest.chars().next()
            && ch != '\n'
            && ch != '\r'
            && rest[ch.len_utf8()..].starts_with(right)
        {
            return true;
        }
        from = after;
    }
    false
}

fn contains_provider_returned_error(lower: &str) -> bool {
    let mut from = 0;
    while let Some(pos) = lower[from..].find("provider") {
        let after_p = from + pos + "provider".len();
        let rest = skip_opt_one(&lower[after_p..]);
        for after in rest {
            if let Some(r2) = after.strip_prefix("returned") {
                for r3 in skip_opt_one(r2) {
                    let r4 = r3.strip_prefix("an").map(skip_opt_one).unwrap_or([r3, r3]);
                    if r4.iter().any(|cand| cand.starts_with("error")) {
                        return true;
                    }
                }
            }
        }
        from = after_p;
    }
    false
}

fn skip_opt_one(s: &str) -> [&str; 2] {
    if let Some(ch) = s.chars().next()
        && ch != '\n'
        && ch != '\r'
    {
        return [s, &s[ch.len_utf8()..]];
    }
    [s, s]
}

fn has_status_code_like(lower: &str, codes: &[u16]) -> bool {
    has_left_status_code(lower, codes) || has_right_status_code(lower, codes)
}

fn has_left_status_code(lower: &str, codes: &[u16]) -> bool {
    const PREFIXES: [&str; 6] = [
        "https",
        "http",
        "status code",
        "status",
        "error code",
        "error",
    ];
    let bytes = lower.as_bytes();
    for prefix in PREFIXES.into_iter().chain(["code"]) {
        let mut from = 0;
        while let Some(pos) = lower[from..].find(prefix) {
            let start = from + pos;
            let mut idx = start + prefix.len();
            if prefix == "status" || prefix == "error" {
                let after_ws = skip_ws(bytes, idx);
                if lower[after_ws..].starts_with("code") {
                    idx = after_ws + 4;
                }
            }
            let mut cursor = skip_ws(bytes, idx);
            if bytes.get(cursor) == Some(&b':') {
                cursor = skip_ws(bytes, cursor + 1);
            }
            if let Some(code) = read_exact_3_digit_code(bytes, cursor)
                && codes.contains(&code)
            {
                return true;
            }
            from = start + 1;
        }
    }
    false
}

fn has_right_status_code(lower: &str, codes: &[u16]) -> bool {
    const SUFFIXES: [&str; 18] = [
        "too many",
        "upstream",
        "bad gateway",
        "service unavailable",
        "internal server",
        "gateway",
        "error",
        "status",
        "request failed",
        "timed out",
        "time out",
        "timedout",
        "timeout",
        "unauthorized",
        "unauthorised",
        "forbidden",
        "web server",
        "connection timed out",
    ];
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i + 3 <= bytes.len() {
        let boundary_before = i == 0 || !is_word_byte(bytes[i - 1]);
        if boundary_before
            && let Some(code) = read_exact_3_digit_code(bytes, i)
            && codes.contains(&code)
        {
            let ws_start = i + 3;
            let ws_end = skip_ws(bytes, ws_start);
            if ws_end > ws_start {
                let tail = &lower[ws_end..];
                if SUFFIXES.iter().any(|s| tail.starts_with(s))
                    || tail.starts_with("origin unreachable")
                    || tail.starts_with("origin is unreachable")
                    || tail.starts_with("a timeout occurred")
                    || tail.starts_with("ssl handshake")
                    || tail.starts_with("invalid ssl certificate")
                    || tail.starts_with("railgun")
                {
                    return true;
                }
            }
        }
        i += 1;
    }
    false
}

fn read_exact_3_digit_code(bytes: &[u8], idx: usize) -> Option<u16> {
    let slice = bytes.get(idx..idx + 3)?;
    if !slice.iter().all(u8::is_ascii_digit) {
        return None;
    }
    if bytes.get(idx + 3).is_some_and(|b| is_word_byte(*b)) {
        return None;
    }
    let val = u16::from(slice[0] - b'0') * 100
        + u16::from(slice[1] - b'0') * 10
        + u16::from(slice[2] - b'0');
    Some(val)
}

fn skip_ws(bytes: &[u8], mut idx: usize) -> usize {
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    idx
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}
