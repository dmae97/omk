/**
 * Extract structured HTTP/provider error metadata from SDK and fetch errors
 * so downstream retry, failover, and route-cooldown policies can classify
 * failures without brittle free-text regex parsing.
 */

import type { AssistantMessage } from "../types.ts";

export interface ProviderErrorMetadata {
	readonly status?: number;
	readonly code?: string;
	readonly type?: string;
	readonly retryAfterMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function readStatus(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
	return undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readHeader(headers: unknown, target: string): string | undefined {
	if (!headers || typeof headers !== "object") return undefined;
	const lowerTarget = target.toLowerCase();
	if (typeof (headers as { get?: unknown }).get === "function") {
		const value = (headers as { get(name: string): string | null | undefined }).get(target);
		return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
	}
	for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
		if (key.toLowerCase() !== lowerTarget) continue;
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
		if (Array.isArray(value) && typeof value[0] === "string" && value[0].trim().length > 0) return value[0].trim();
	}
	return undefined;
}

/** Parse `retry-after-ms` or `retry-after` (numeric seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterHeadersMs(headers: unknown, now = Date.now): number | undefined {
	const rawMs = readHeader(headers, "retry-after-ms");
	if (rawMs !== undefined) {
		const parsed = Number(rawMs);
		if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
	}
	const rawRetryAfter = readHeader(headers, "retry-after");
	if (rawRetryAfter === undefined) return undefined;
	const seconds = Number(rawRetryAfter);
	if (Number.isFinite(seconds)) {
		return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
	}
	const dateMs = Date.parse(rawRetryAfter);
	if (Number.isFinite(dateMs)) {
		return Math.max(0, Math.round(dateMs - now()));
	}
	return undefined;
}

/** Extract structured status, code, type, and retry-after metadata from a provider error object. */
export function extractProviderErrorMetadata(error: unknown, now = Date.now): ProviderErrorMetadata {
	const rec = asRecord(error);
	if (!rec) return {};
	const nestedError = asRecord(rec.error);
	const deepError = asRecord(nestedError?.error);
	const response = asRecord(rec.response);
	const metadata = asRecord(rec.$metadata);

	const status =
		readStatus(rec.status) ??
		readStatus(rec.statusCode) ??
		readStatus(response?.status) ??
		readStatus(metadata?.httpStatusCode) ??
		readStatus(nestedError?.status);

	const code =
		readNonEmptyString(rec.code) ?? readNonEmptyString(nestedError?.code) ?? readNonEmptyString(deepError?.code);

	const type =
		readNonEmptyString(rec.type) ?? readNonEmptyString(nestedError?.type) ?? readNonEmptyString(deepError?.type);

	const directRetryMs =
		typeof rec.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs >= 0
			? Math.round(rec.retryAfterMs)
			: undefined;
	const retryAfterMs =
		directRetryMs ?? parseRetryAfterHeadersMs(rec.headers, now) ?? parseRetryAfterHeadersMs(response?.headers, now);

	return {
		...(status !== undefined ? { status } : {}),
		...(code !== undefined ? { code } : {}),
		...(type !== undefined ? { type } : {}),
		...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
	};
}

/** Attach structured provider error metadata to an errored AssistantMessage without clobbering existing values. */
export function applyProviderErrorMetadata(output: AssistantMessage, error: unknown, now = Date.now): void {
	const meta = extractProviderErrorMetadata(error, now);
	if (meta.code !== undefined && output.providerErrorCode === undefined) {
		output.providerErrorCode = meta.code;
	}
	if (
		meta.status !== undefined ||
		meta.code !== undefined ||
		meta.type !== undefined ||
		meta.retryAfterMs !== undefined
	) {
		output.providerError = {
			...(meta.status !== undefined ? { status: meta.status } : {}),
			...(meta.code !== undefined ? { code: meta.code } : {}),
			...(meta.type !== undefined ? { type: meta.type } : {}),
			...(meta.retryAfterMs !== undefined ? { retryAfterMs: meta.retryAfterMs } : {}),
			...output.providerError,
		};
	}
}
