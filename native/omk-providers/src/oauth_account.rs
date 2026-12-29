//! Which stored OAuth account a provider uses. Refresh and storage stay with the host.
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

/// Providers whose login stores a fixed key: it never refreshes, it is sent unchanged and it
/// does not alter the model catalog. Every other OAuth provider needs the host.
const STATIC_TOKEN_PROVIDERS: [&str; 2] = ["opencode-go", "opencode-zen"];

/// The stored token when it can be used without the host, otherwise `None`.
pub(crate) fn static_token<'a>(provider: &str, credential: &'a Value) -> Option<&'a str> {
    if !STATIC_TOKEN_PROVIDERS.contains(&provider) {
        return None;
    }
    let account = selected_account(credential);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    if account["expires"].as_f64()? <= now.as_secs_f64() * 1000.0 {
        return None;
    }
    account["access"].as_str().filter(|token| !token.is_empty())
}

/// The account selected in a stored `oauth` credential. Without an account list the
/// credential itself is the account.
pub fn selected_account(credential: &Value) -> &Value {
    match credential.get("accounts").and_then(Value::as_array) {
        Some(accounts) if !accounts.is_empty() => {
            &accounts[selected_index(credential, accounts.len())]
        }
        _ => credential,
    }
}

/// `nextAccount` is the legacy cursor, read only when `activeAccount` is absent or null.
/// Indexes wrap in both directions; anything but an integral number selects the first account.
fn selected_index(credential: &Value, count: usize) -> usize {
    ["activeAccount", "nextAccount"]
        .into_iter()
        .filter_map(|field| credential.get(field))
        .find(|index| !index.is_null())
        .and_then(Value::as_f64)
        .filter(|index| index.fract() == 0.0)
        .map_or(0, |index| index.rem_euclid(count as f64) as usize)
}
