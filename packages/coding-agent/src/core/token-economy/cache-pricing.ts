/**
 * Cache pricing ratios and WeakMap-cached message token estimates for CacheCostGate.
 */
import type { AgentMessage } from "omk-agent-core";
import { resolveFrontierFamily } from "../frontier-harness/frontier-harness-resolver.ts";
import { estimateTextTokensFromParts } from "../text-token-estimate.ts";
import type { CachePricingProfile, TokenEconomyModelRef } from "./types.ts";

export const DEFAULT_EXPECTED_REMAINING_TURNS = 8;
export const DEFAULT_PRESSURE_OVERRIDE_PERCENT = 72;

const MESSAGE_TOKEN_CACHE = new WeakMap<object, number>();

const FAMILY_CACHE_DEFAULTS: Readonly<Record<string, { readonly c: number; readonly w: number }>> = {
	claude: { c: 0.1, w: 1.25 },
	"openai-codex": { c: 0.1, w: 1.0 },
	gemini: { c: 0.1, w: 1.0 },
	deepseek: { c: 0.1, w: 1.0 },
	grok: { c: 0.1, w: 1.0 },
	kimi: { c: 0.1, w: 1.0 },
	devin: { c: 0.1, w: 1.0 },
};

/** Resolve cache read ratio `c` and cache write ratio `w` relative to uncached input cost. */
export function resolveCacheDiscountRatio(model?: TokenEconomyModelRef): CachePricingProfile {
	const inputRate = model?.cost?.input;
	const cacheReadRate = model?.cost?.cacheRead;
	const cacheWriteRate = model?.cost?.cacheWrite;
	if (
		typeof inputRate === "number" &&
		Number.isFinite(inputRate) &&
		inputRate > 0 &&
		typeof cacheReadRate === "number" &&
		Number.isFinite(cacheReadRate) &&
		cacheReadRate >= 0
	) {
		const c = Math.max(0, Math.min(1, cacheReadRate / inputRate));
		const w =
			typeof cacheWriteRate === "number" && Number.isFinite(cacheWriteRate) && cacheWriteRate >= 0
				? Math.max(0, cacheWriteRate / inputRate)
				: 1.0;
		return { cacheReadRatio: Number(c.toFixed(4)), cacheWriteRatio: Number(w.toFixed(4)), source: "model_cost" };
	}
	const family = resolveFrontierFamily(model);
	if (family && FAMILY_CACHE_DEFAULTS[family]) {
		const d = FAMILY_CACHE_DEFAULTS[family];
		return { cacheReadRatio: d.c, cacheWriteRatio: d.w, source: "family_default" };
	}
	return { cacheReadRatio: 1.0, cacheWriteRatio: 1.0, source: "uncached_fallback" };
}

export function estimateSingleMessageTokens(msg: AgentMessage): number {
	const cached = MESSAGE_TOKEN_CACHE.get(msg as object);
	if (cached !== undefined) return cached;
	const parts: string[] = [];
	const rec = msg as unknown as { content?: unknown; command?: unknown; output?: unknown; summary?: unknown };
	if (typeof rec.content === "string") parts.push(rec.content);
	else if (Array.isArray(rec.content)) {
		for (const block of rec.content) {
			if (!block || typeof block !== "object") continue;
			const item = block as { type?: unknown; text?: unknown; thinking?: unknown; arguments?: unknown };
			if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
			else if (item.type === "thinking" && typeof item.thinking === "string") parts.push(item.thinking);
			else if (item.type === "toolCall" && item.arguments !== undefined) {
				try {
					parts.push(JSON.stringify(item.arguments));
				} catch {
					/* ignore unserializable args */
				}
			}
		}
	}
	if (typeof rec.command === "string") parts.push(rec.command);
	if (typeof rec.output === "string") parts.push(rec.output);
	if (typeof rec.summary === "string") parts.push(rec.summary);
	const tokens = parts.length === 0 ? 0 : estimateTextTokensFromParts(parts).tokens;
	MESSAGE_TOKEN_CACHE.set(msg as object, tokens);
	return tokens;
}

export function estimateMessageSliceTokens(messages: readonly AgentMessage[], startIndex = 0): number {
	let total = 0;
	for (let i = Math.max(0, startIndex); i < messages.length; i++) {
		total += estimateSingleMessageTokens(messages[i]);
	}
	return total;
}

export function findEarliestChangedMessageIndex(
	original: readonly AgentMessage[],
	projected: readonly AgentMessage[],
): number {
	const shared = Math.min(original.length, projected.length);
	for (let i = 0; i < shared; i++) {
		if (original[i] !== projected[i]) return i;
	}
	return original.length !== projected.length ? shared : -1;
}
