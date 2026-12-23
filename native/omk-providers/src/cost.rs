//! Model pricing classification and usage cost arithmetic matching the Node oracle.
//!
//! Adapted in part from 1jehuang/jcode (`crates/jcode-provider-core/src/{pricing,route_pricing}.rs`,
//! commit `8bbcecc41f737e137d658e95a40678bb45be529e`, MIT License,
//! Copyright (c) 2025 Jeremy Huang) and aligned with OMK's Node oracle
//! (`packages/ai/src/models.ts` and `packages/ai/src/usage-share.ts`).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PricingStatus {
    Known,
    Free,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRates {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTokens {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub cache_write_1h: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageCost {
    pub input: f64,
    pub output: f64,
    pub cache_read: f64,
    pub cache_write: f64,
    pub total: f64,
    pub pricing_status: PricingStatus,
}

pub fn non_negative_token_count(value: f64) -> f64 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        0.0
    }
}

pub fn get_model_pricing_status(
    model_id: &str,
    rates: &ModelRates,
    explicit: Option<PricingStatus>,
) -> PricingStatus {
    if let Some(status) = explicit {
        return status;
    }
    if rates.input > 0.0 || rates.output > 0.0 || rates.cache_read > 0.0 || rates.cache_write > 0.0
    {
        return PricingStatus::Known;
    }
    let id = model_id.to_ascii_lowercase();
    if id.ends_with(":free") || id.ends_with("-free") {
        return PricingStatus::Free;
    }
    PricingStatus::Unknown
}

pub fn is_cost_comparable_for_routing(
    model_id: &str,
    rates: &ModelRates,
    explicit: Option<PricingStatus>,
) -> bool {
    get_model_pricing_status(model_id, rates, explicit) != PricingStatus::Unknown
}

pub fn resolve_comparable_cost_usd(cost: &UsageCost) -> Option<f64> {
    if cost.pricing_status == PricingStatus::Unknown {
        None
    } else {
        Some(cost.total)
    }
}

pub fn calculate_cost(
    model_id: &str,
    rates: &ModelRates,
    explicit: Option<PricingStatus>,
    usage: &UsageTokens,
) -> UsageCost {
    let pricing_status = get_model_pricing_status(model_id, rates, explicit);
    if matches!(pricing_status, PricingStatus::Unknown | PricingStatus::Free) {
        return UsageCost {
            input: 0.0,
            output: 0.0,
            cache_read: 0.0,
            cache_write: 0.0,
            total: 0.0,
            pricing_status,
        };
    }
    let input_tokens = non_negative_token_count(usage.input);
    let output_tokens = non_negative_token_count(usage.output);
    let cache_read_tokens = non_negative_token_count(usage.cache_read);
    let cache_write_tokens = non_negative_token_count(usage.cache_write);
    let long_write = cache_write_tokens.min(non_negative_token_count(
        usage.cache_write_1h.unwrap_or(0.0),
    ));
    let short_write = cache_write_tokens - long_write;

    let input = (rates.input / 1_000_000.0) * input_tokens;
    let output = (rates.output / 1_000_000.0) * output_tokens;
    let cache_read = (rates.cache_read / 1_000_000.0) * cache_read_tokens;
    let cache_write =
        (rates.cache_write * short_write + rates.input * 2.0 * long_write) / 1_000_000.0;
    let total = input + output + cache_read + cache_write;
    UsageCost {
        input,
        output,
        cache_read,
        cache_write,
        total,
        pricing_status,
    }
}
