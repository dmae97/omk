import type { Api, CacheRetention, Context, Model, ThinkingLevel } from "omk-ai";

export type PromptCacheRetentionSetting = CacheRetention | "auto";

const DEEP_REASONING_LEVELS: ReadonlySet<ThinkingLevel> = new Set(["high", "xhigh", "max", "ultra"]);
const LONG_CACHE_CONTEXT_TOKEN_THRESHOLD = 24_000;
const DEEP_REASONING_CONTEXT_TOKEN_THRESHOLD = 12_000;
const SLOW_TURN_DURATION_MS_THRESHOLD = 120_000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const IMAGE_TOKEN_ESTIMATE = 1_600;

export function parsePromptCacheRetention(value: unknown): PromptCacheRetentionSetting | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "none" || normalized === "short" || normalized === "long" || normalized === "auto") {
		return normalized;
	}
	return undefined;
}

function estimateContentChars(content: unknown): { chars: number; images: number } {
	if (typeof content === "string") return { chars: content.length, images: 0 };
	if (!Array.isArray(content)) return { chars: 0, images: 0 };
	let chars = 0;
	let images = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const typed = block as {
			type?: unknown;
			text?: unknown;
			thinking?: unknown;
			arguments?: unknown;
			name?: unknown;
		};
		if (typed.type === "text" && typeof typed.text === "string") {
			chars += typed.text.length;
		} else if (typed.type === "thinking" && typeof typed.thinking === "string") {
			chars += typed.thinking.length;
		} else if (typed.type === "toolCall") {
			if (typeof typed.name === "string") chars += typed.name.length;
			if (typed.arguments !== undefined) {
				try {
					chars += JSON.stringify(typed.arguments).length;
				} catch {
					chars += 128;
				}
			}
		} else if (typed.type === "image") {
			images += 1;
		}
	}
	return { chars, images };
}

export function estimateContextInputTokens(context: Pick<Context, "systemPrompt" | "messages" | "tools">): number {
	let chars = context.systemPrompt?.length ?? 0;
	let images = 0;

	if (context.tools) {
		for (const tool of context.tools) {
			chars += tool.name.length + tool.description.length;
			try {
				chars += JSON.stringify(tool.parameters).length;
			} catch {
				chars += 256;
			}
		}
	}

	for (const message of context.messages) {
		const stats = estimateContentChars(message.content);
		chars += stats.chars;
		images += stats.images;
	}

	return Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE) + images * IMAGE_TOKEN_ESTIMATE;
}

function supportsLongRetentionForModel(model: Pick<Model<Api>, "provider" | "compat">): boolean {
	const compat = model.compat as { supportsLongCacheRetention?: boolean } | undefined;
	if (compat?.supportsLongCacheRetention !== undefined) {
		return compat.supportsLongCacheRetention;
	}
	return model.provider !== "fireworks";
}

export interface ResolveEffectiveCacheRetentionInput {
	readonly model: Pick<Model<Api>, "provider" | "compat">;
	readonly context: Pick<Context, "systemPrompt" | "messages" | "tools">;
	readonly explicitOption?: CacheRetention;
	readonly envValue?: string;
	readonly settingsValue?: PromptCacheRetentionSetting;
	readonly reasoning?: ThinkingLevel;
	readonly lastTurnDurationMs?: number;
}

/**
 * Resolve effective per-request prompt cache retention.
 *
 * Precedence: explicitOption > OMK_CACHE_RETENTION env > settings.cacheRetention > undefined.
 * When resolved to `"auto"`, promotes `"short"` -> `"long"` when the turn profile
 * justifies a 1h/extended TTL (slow prior turn, large context, or multi-turn/substantial
 * deep reasoning) and fails closed to `"short"` if the model disables long retention.
 */
export function resolveEffectiveCacheRetention(input: ResolveEffectiveCacheRetentionInput): CacheRetention | undefined {
	if (input.explicitOption !== undefined) return input.explicitOption;

	const configured = parsePromptCacheRetention(input.envValue) ?? parsePromptCacheRetention(input.settingsValue);
	if (configured === undefined) return undefined;
	if (configured !== "auto") return configured;

	if (!supportsLongRetentionForModel(input.model)) return "short";

	if (input.lastTurnDurationMs !== undefined && input.lastTurnDurationMs >= SLOW_TURN_DURATION_MS_THRESHOLD) {
		return "long";
	}

	const estimatedTokens = estimateContextInputTokens(input.context);
	if (estimatedTokens >= LONG_CACHE_CONTEXT_TOKEN_THRESHOLD) {
		return "long";
	}

	if (input.reasoning !== undefined && DEEP_REASONING_LEVELS.has(input.reasoning)) {
		const isMultiTurn = input.context.messages.length >= 2;
		if (isMultiTurn || estimatedTokens >= DEEP_REASONING_CONTEXT_TOKEN_THRESHOLD) {
			return "long";
		}
	}

	return "short";
}

export class AdaptiveCacheRetentionTracker {
	private readonly now: () => number;
	private lastDurationMs: number | undefined;

	constructor(now: () => number = () => performance.now()) {
		this.now = now;
	}

	get lastTurnDurationMs(): number | undefined {
		return this.lastDurationMs;
	}

	beginTurn(): () => void {
		const startedAt = this.now();
		let finished = false;
		return () => {
			if (finished) return;
			finished = true;
			const elapsed = this.now() - startedAt;
			if (Number.isFinite(elapsed) && elapsed >= 0) {
				this.lastDurationMs = elapsed;
			}
		};
	}
}
