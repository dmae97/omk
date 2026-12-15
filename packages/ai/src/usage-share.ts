/**
 * Shared cache-share arithmetic.
 *
 * Every adapter stores `Usage.input` as *uncached* input (cache reads and
 * writes excluded). Cache share is therefore
 * `cacheRead / (input + cacheRead + cacheWrite)`; cumulative shares are
 * computed from token sums, never as a mean of per-request percentages.
 */

export interface CacheShareTokens {
	readonly input: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

export function nonNegativeTokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Prompt-side tokens: uncached input plus cache reads plus cache writes. */
export function promptSideTokens(usage: CacheShareTokens): number {
	return (
		nonNegativeTokenCount(usage.input) +
		nonNegativeTokenCount(usage.cacheRead) +
		nonNegativeTokenCount(usage.cacheWrite)
	);
}

/** Cache-read share in [0, 1], or `undefined` when there is no prompt-side usage. */
export function cacheReadShare(usage: CacheShareTokens): number | undefined {
	const prompt = promptSideTokens(usage);
	return prompt === 0 ? undefined : nonNegativeTokenCount(usage.cacheRead) / prompt;
}

/** Cumulative share from token sums across requests. */
export function cumulativeCacheReadShare(usages: Iterable<CacheShareTokens>): number | undefined {
	let input = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	for (const usage of usages) {
		input += nonNegativeTokenCount(usage.input);
		cacheRead += nonNegativeTokenCount(usage.cacheRead);
		cacheWrite += nonNegativeTokenCount(usage.cacheWrite);
	}
	return cacheReadShare({ input, cacheRead, cacheWrite });
}

/**
 * Normalize a provider total that *includes* cache reads and writes (OpenAI
 * `input_tokens` / `prompt_tokens`) into uncached input.
 */
export function uncachedInputFromInclusiveTotal(total: number, cacheRead: number, cacheWrite: number): number {
	return Math.max(
		0,
		nonNegativeTokenCount(total) - nonNegativeTokenCount(cacheRead) - nonNegativeTokenCount(cacheWrite),
	);
}

export interface StreamingUsageFields {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	totalTokens: number;
}

/** Apply Anthropic message_start / message_delta usage with non-negative sanitization and 1h clamping. */
export function applyAnthropicUsageUpdate(
	target: StreamingUsageFields,
	raw: {
		readonly input_tokens?: number | null;
		readonly output_tokens?: number | null;
		readonly cache_read_input_tokens?: number | null;
		readonly cache_creation_input_tokens?: number | null;
		readonly cache_creation?: { readonly ephemeral_1h_input_tokens?: number | null } | null;
	},
	isInitial: boolean,
): void {
	if (isInitial || raw.input_tokens != null) target.input = nonNegativeTokenCount(raw.input_tokens);
	if (isInitial || raw.output_tokens != null) target.output = nonNegativeTokenCount(raw.output_tokens);
	if (isInitial || raw.cache_read_input_tokens != null)
		target.cacheRead = nonNegativeTokenCount(raw.cache_read_input_tokens);
	if (isInitial || raw.cache_creation_input_tokens != null) {
		target.cacheWrite = nonNegativeTokenCount(raw.cache_creation_input_tokens);
	}
	if (isInitial || raw.cache_creation?.ephemeral_1h_input_tokens != null) {
		target.cacheWrite1h = nonNegativeTokenCount(raw.cache_creation?.ephemeral_1h_input_tokens);
	}
	if (target.cacheWrite1h !== undefined && target.cacheWrite1h > target.cacheWrite) {
		target.cacheWrite1h = target.cacheWrite;
	}
	target.totalTokens = target.input + target.output + target.cacheRead + target.cacheWrite;
}

/** Normalize Google Generative AI / Vertex streaming usageMetadata without negative uncached input. */
export function parseGoogleUsageMetadata(raw: {
	readonly promptTokenCount?: number | null;
	readonly cachedContentTokenCount?: number | null;
	readonly candidatesTokenCount?: number | null;
	readonly thoughtsTokenCount?: number | null;
	readonly totalTokenCount?: number | null;
}): StreamingUsageFields {
	const cacheRead = nonNegativeTokenCount(raw.cachedContentTokenCount);
	const input = uncachedInputFromInclusiveTotal(nonNegativeTokenCount(raw.promptTokenCount), cacheRead, 0);
	const output = nonNegativeTokenCount(raw.candidatesTokenCount) + nonNegativeTokenCount(raw.thoughtsTokenCount);
	const totalTokens = nonNegativeTokenCount(raw.totalTokenCount) || input + output + cacheRead;
	return { input, output, cacheRead, cacheWrite: 0, totalTokens };
}

/** Normalize Bedrock Converse stream metadata usage including cacheRead and cacheWrite in totalTokens fallback. */
export function parseBedrockUsage(raw: {
	readonly inputTokens?: number | null;
	readonly outputTokens?: number | null;
	readonly cacheReadInputTokens?: number | null;
	readonly cacheWriteInputTokens?: number | null;
	readonly totalTokens?: number | null;
}): StreamingUsageFields {
	const input = nonNegativeTokenCount(raw.inputTokens);
	const output = nonNegativeTokenCount(raw.outputTokens);
	const cacheRead = nonNegativeTokenCount(raw.cacheReadInputTokens);
	const cacheWrite = nonNegativeTokenCount(raw.cacheWriteInputTokens);
	const totalTokens = nonNegativeTokenCount(raw.totalTokens) || input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, totalTokens };
}

/**
 * Providers whose `Usage.input` semantics were checked against both adapter
 * code and the provider's own documentation. Anything else is reported as
 * unverified in usage coverage.
 */
export const VERIFIED_USAGE_INPUT_PROVIDERS: ReadonlySet<string> = new Set([
	"openai",
	"azure-openai-responses",
	"openai-codex",
	"anthropic",
	"google",
	"google-vertex",
]);

export function isUsageInputSemanticsVerified(provider: string | undefined): boolean {
	return provider !== undefined && VERIFIED_USAGE_INPUT_PROVIDERS.has(provider);
}
