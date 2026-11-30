export interface LoopRecord {
	readonly toolName: string;
	readonly args: unknown;
}

export interface LoopPolicy {
	readonly warnAfter?: number;
	readonly stopAfter?: number;
}

export interface LoopDetection {
	readonly kind: "warn" | "stop";
	readonly toolName: string;
	/** Consecutive repetitions: calls for a single-call streak, whole cycles otherwise. */
	readonly count: number;
	/** Cycle length when the loop spans more than one call. */
	readonly period?: number;
	/** Tool names of the repeating cycle, oldest first. */
	readonly cycle?: readonly string[];
}

/** Longest multi-call cycle checked; longer cycles fall to the near-duplicate stall steer. */
const MAX_CYCLE_PERIOD = 3;

function signature(record: LoopRecord): string {
	return `${record.toolName}:${stableJson(record.args)}`;
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
		left.localeCompare(right),
	);
	return `{${entries.map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`).join(",")}}`;
}

function trailingRepeats(signatures: readonly string[], period: number): number {
	const end = signatures.length;
	let repeats = 1;
	while (end - (repeats + 1) * period >= 0) {
		const offset = end - (repeats + 1) * period;
		for (let index = 0; index < period; index += 1) {
			if (signatures[offset + index] !== signatures[end - period + index]) return repeats;
		}
		repeats += 1;
	}
	return repeats;
}

export function detectIdenticalLoop(
	records: readonly LoopRecord[],
	policy: LoopPolicy = {},
): LoopDetection | undefined {
	const warnAfter = policy.warnAfter ?? 3;
	const stopAfter = policy.stopAfter ?? 6;
	const last = records.at(-1);
	if (!last) return undefined;
	const signatures = records.map(signature);
	let warning: LoopDetection | undefined;
	for (let period = 1; period <= MAX_CYCLE_PERIOD && period <= signatures.length; period += 1) {
		const block = signatures.slice(-period);
		// A block of one repeated call is the period-1 streak, already counted.
		if (period > 1 && block.every((entry) => entry === block[0])) continue;
		const count = trailingRepeats(signatures, period);
		// One pass through distinct calls is not a cycle, whatever warnAfter says.
		if (count < warnAfter || (period > 1 && count < 2)) continue;
		const shape = period === 1 ? {} : { period, cycle: records.slice(-period).map((record) => record.toolName) };
		if (count >= stopAfter) return { kind: "stop", toolName: last.toolName, count, ...shape };
		warning ??= { kind: "warn", toolName: last.toolName, count, ...shape };
	}
	return warning;
}
