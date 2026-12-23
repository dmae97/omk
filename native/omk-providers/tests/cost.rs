use omk_providers::cost::{
    ModelRates, PricingStatus, calculate_cost, get_model_pricing_status,
    is_cost_comparable_for_routing, resolve_comparable_cost_usd,
};
use serde::Deserialize;
use serde_json::{Value, value::RawValue};

#[derive(Deserialize)]
struct CostFixture {
    schema: String,
    cases: Vec<CostCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CostCase {
    id: String,
    model_id: String,
    rates: ModelRates,
    pricing_status: Option<PricingStatus>,
    usage: RawUsage,
    status: PricingStatus,
    comparable: bool,
    cost: RawCost,
    resolved_usd: Option<Box<RawValue>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCost {
    input: Box<RawValue>,
    output: Box<RawValue>,
    cache_read: Box<RawValue>,
    cache_write: Box<RawValue>,
    total: Box<RawValue>,
    pricing_status: PricingStatus,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawUsage {
    input: Value,
    output: Value,
    cache_read: Value,
    cache_write: Value,
    cache_write_1h: Option<Value>,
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

fn parse_raw_f64(raw: &RawValue) -> f64 {
    // Parse exact decimal text with std's Eisel-Lemire parser because serde_json
    // omits `float_roundtrip` in the B1-locked feature set.
    raw.get()
        .parse::<f64>()
        .unwrap_or_else(|e| panic!("invalid raw float {}: {e}", raw.get()))
}

fn assert_bits_eq(got: f64, expected: f64, label: &str) {
    assert_eq!(
        got.to_bits(),
        expected.to_bits(),
        "{label}: expected {expected}, got {got}"
    );
}

#[test]
fn replays_node_cost_oracle_fixture() {
    let raw = include_str!("fixtures/k1-cost.json");
    let fixture: CostFixture = serde_json::from_str(raw).expect("valid cost fixture");
    assert_eq!(fixture.schema, "omk.k1-cost.v1");

    for case in &fixture.cases {
        let usage = omk_providers::cost::UsageTokens {
            input: decode_number(&case.usage.input),
            output: decode_number(&case.usage.output),
            cache_read: decode_number(&case.usage.cache_read),
            cache_write: decode_number(&case.usage.cache_write),
            cache_write_1h: case.usage.cache_write_1h.as_ref().map(decode_number),
        };
        assert_eq!(
            get_model_pricing_status(&case.model_id, &case.rates, case.pricing_status),
            case.status,
            "{}: pricing status mismatch",
            case.id
        );
        assert_eq!(
            is_cost_comparable_for_routing(&case.model_id, &case.rates, case.pricing_status),
            case.comparable,
            "{}: comparability mismatch",
            case.id
        );
        let got = calculate_cost(&case.model_id, &case.rates, case.pricing_status, &usage);
        assert_eq!(got.pricing_status, case.cost.pricing_status, "{}", case.id);
        assert_bits_eq(
            got.input,
            parse_raw_f64(&case.cost.input),
            &format!("{}.input", case.id),
        );
        assert_bits_eq(
            got.output,
            parse_raw_f64(&case.cost.output),
            &format!("{}.output", case.id),
        );
        assert_bits_eq(
            got.cache_read,
            parse_raw_f64(&case.cost.cache_read),
            &format!("{}.cache_read", case.id),
        );
        assert_bits_eq(
            got.cache_write,
            parse_raw_f64(&case.cost.cache_write),
            &format!("{}.cache_write", case.id),
        );
        assert_bits_eq(
            got.total,
            parse_raw_f64(&case.cost.total),
            &format!("{}.total", case.id),
        );
        let resolved = resolve_comparable_cost_usd(&got);
        match (resolved, &case.resolved_usd) {
            (Some(a), Some(b)) => {
                assert_bits_eq(a, parse_raw_f64(b), &format!("{}.resolved_usd", case.id))
            }
            (None, None) => {}
            _ => panic!("{}: resolved_usd mismatch", case.id),
        }
    }
}
