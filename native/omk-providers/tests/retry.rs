use omk_providers::retry::{
    compute_provider_retry_delay, is_retryable_assistant_error, is_retryable_provider_error,
    retry_backoff_delay_ms, validate_provider_retry_options,
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetryFixture {
    schema: String,
    delay_cases: Vec<DelayCase>,
    backoff_cases: Vec<BackoffCase>,
    assistant_error_cases: Vec<AssistantErrorCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DelayCase {
    id: String,
    headers: Vec<(String, String)>,
    retry_index: i64,
    max_retry_delay_ms: Option<f64>,
    error_message: String,
    now_ms: f64,
    random_value: f64,
    ok_ms: Option<f64>,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackoffCase {
    id: String,
    base_delay_ms: Value,
    attempt: Value,
    delay_ms: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssistantErrorCase {
    id: String,
    stop_reason: String,
    error_message: Option<String>,
    retryable: bool,
}

fn decode_number(value: &Value) -> f64 {
    match value {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) if s == "NaN" => f64::NAN,
        Value::String(s) if s == "Infinity" => f64::INFINITY,
        Value::String(s) if s == "-Infinity" => f64::NEG_INFINITY,
        other => panic!("unexpected encoded number: {other}"),
    }
}

#[test]
fn replays_node_retry_oracle_fixture() {
    let raw = include_str!("fixtures/k1-retry.json");
    let fixture: RetryFixture = serde_json::from_str(raw).expect("valid retry fixture");
    assert_eq!(fixture.schema, "omk.k1-retry.v1");

    for case in &fixture.delay_cases {
        let headers: Vec<(&str, &str)> = case
            .headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let actual = compute_provider_retry_delay(
            &headers,
            case.retry_index,
            case.max_retry_delay_ms,
            &case.error_message,
            case.now_ms,
            case.random_value,
        );
        match (case.ok_ms, &case.error) {
            (Some(expected_ms), None) => {
                let got = actual.unwrap_or_else(|e| panic!("{}: unexpected err {e}", case.id));
                assert_eq!(
                    got.to_bits(),
                    expected_ms.to_bits(),
                    "{}: expected {expected_ms}, got {got}",
                    case.id
                );
            }
            (None, Some(expected_err)) => {
                let got = actual.expect_err(&format!("{}: expected err", case.id));
                assert_eq!(got, *expected_err, "{}: error mismatch", case.id);
            }
            _ => panic!("{}: malformed fixture expectation", case.id),
        }
    }

    for case in &fixture.backoff_cases {
        let got = retry_backoff_delay_ms(
            decode_number(&case.base_delay_ms),
            decode_number(&case.attempt),
        );
        assert_eq!(
            got.to_bits(),
            case.delay_ms.to_bits(),
            "{}: expected {}, got {got}",
            case.id,
            case.delay_ms
        );
    }

    for case in &fixture.assistant_error_cases {
        let got = is_retryable_assistant_error(&case.stop_reason, case.error_message.as_deref());
        assert_eq!(
            got, case.retryable,
            "{}: expected {}, got {got}",
            case.id, case.retryable
        );
    }
}

#[test]
fn retryable_provider_error_and_option_validation() {
    assert!(is_retryable_provider_error(Some(400), Some("true")));
    assert!(!is_retryable_provider_error(Some(500), Some("false")));
    assert!(is_retryable_provider_error(None, None));
    assert!(is_retryable_provider_error(Some(408), None));
    assert!(is_retryable_provider_error(Some(409), None));
    assert!(is_retryable_provider_error(Some(429), None));
    assert!(is_retryable_provider_error(Some(500), None));
    assert!(is_retryable_provider_error(Some(503), None));
    assert!(!is_retryable_provider_error(Some(400), None));
    assert!(!is_retryable_provider_error(Some(401), None));

    assert!(validate_provider_retry_options(0, None).is_ok());
    assert!(validate_provider_retry_options(3, Some(0.0)).is_ok());
    assert!(validate_provider_retry_options(-1, None).is_err());
    assert!(validate_provider_retry_options(0, Some(-1.0)).is_err());
    assert!(validate_provider_retry_options(0, Some(f64::NAN)).is_err());
    assert!(validate_provider_retry_options(0, Some(f64::INFINITY)).is_err());
}
