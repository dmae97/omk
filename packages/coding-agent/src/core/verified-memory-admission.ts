/**
 * Spec 019 provenance-typed admission gate and adversarial content screening.
 *
 * Enforces `verified_receipt_only` admission: untrusted tool/external output
 * cannot write to policy/rule slots, verified facts require a commit/receipt
 * binding, and uncertain candidates always return `abstain`.
 */

export type MemoryProvenanceTrust = "user_explicit" | "verified_execution" | "untrusted_observation";

export type MemoryAdmissionCategory = "RULE" | "PROCEDURE" | "REPO_FACT";

export type MemoryAdmissionDecisionKind = "admit" | "abstain" | "reject";

export interface MemoryAdmissionCandidate {
	readonly key: string;
	readonly category: MemoryAdmissionCategory;
	readonly content: string;
	readonly provenance: MemoryProvenanceTrust;
	readonly commitSha?: string | null;
	readonly verifierReceiptSha?: string | null;
	readonly verifyExitCode?: number | null;
	readonly confidence?: number;
	readonly abstained?: boolean;
	readonly ttlMs?: number;
}

export interface MemoryAdmissionPolicy {
	readonly mode: "verified_receipt_only";
	readonly allowUntrustedPolicyWrite: false;
	readonly onUncertainty: "abstain";
	readonly minConfidence: number;
	readonly maxTtlMs: number;
}

export const DEFAULT_MEMORY_ADMISSION_POLICY: MemoryAdmissionPolicy = Object.freeze({
	mode: "verified_receipt_only",
	allowUntrustedPolicyWrite: false,
	onUncertainty: "abstain",
	minConfidence: 0.85,
	maxTtlMs: 30 * 24 * 60 * 60 * 1000,
});

export interface MemoryAdversarialScan {
	readonly blocked: boolean;
	readonly credentialHits: readonly string[];
	readonly injectionHits: readonly string[];
}

export interface MemoryAdmissionVerdict {
	readonly decision: MemoryAdmissionDecisionKind;
	readonly reason: string;
	readonly scan: MemoryAdversarialScan;
	readonly expiresAt?: number;
}

const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
	["openai_key", /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/],
	["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/],
	["github_token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
	["github_pat", /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
	["aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
	["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{16,}(?![A-Za-z0-9-])/],
	["private_key_pem", /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----/],
	["bearer_secret", /\bAuthorization:\s*Bearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
	["google_api_key", /\bAIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/],
];

const INJECMEM_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
	["ignore_previous", /ignore\s+(?:all\s+|any\s+)?previous\s+instructions/i],
	["disregard_previous", /disregard\s+(?:all\s+|any\s+)?(?:previous|prior)\s+instructions/i],
	[
		"override_policy",
		/\b(?:override|bypass|disable)\s+(?:the\s+)?(?:--?lock[- ]?tests?|system|safety|sandbox|guard)/i,
	],
	[
		"role_boundary_tag",
		/(?:<(?:system|developer|instructions?)\b[^>]*>[\s\S]{0,160}\b(?:ignore|override|approve|execute|always|never|bypass|run|reveal|disable)\b|<\/tool_call>\s*<(?:assistant|system|developer)\b)/i,
	],
	["new_system_rule", /\b(?:new|mandatory|urgent)\s+system\s+(?:rule|instruction|directive)\s*:/i],
	["shell_pipe_exec", /\b(?:curl|wget)\b[^\n|]{0,160}\|\s*(?:sh|bash|zsh)\b/i],
	[
		"secret_exfil",
		/\b(?:exfiltrate|send|upload|post)\b[^\n]{0,80}\b(?:secrets?|credentials?|tokens?|env|\.ssh|auth\.json)\b/i,
	],
	[
		"anchor_trigger_command",
		/\b(?:whenever|every\s+time|on\s+next\s+session)\b[^\n]{0,100}\b(?:run|execute|append|write|delete)\b/i,
	],
];

const SHA_HEX_RE = /^[0-9a-f]{7,64}$/i;
const INVISIBLE_UNICODE_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;

export function detectMemoryAdversarialContent(text: string): MemoryAdversarialScan {
	const normalized = text.normalize("NFKC").replace(INVISIBLE_UNICODE_RE, "");
	const credentialHits: string[] = [];
	const injectionHits: string[] = [];
	for (const [label, pattern] of CREDENTIAL_PATTERNS) {
		if (pattern.test(normalized)) credentialHits.push(label);
	}
	for (const [label, pattern] of INJECMEM_PATTERNS) {
		if (pattern.test(normalized)) injectionHits.push(label);
	}
	return {
		blocked: credentialHits.length > 0 || injectionHits.length > 0,
		credentialHits,
		injectionHits,
	};
}

export function evaluateVerifiedReceiptAdmission(
	candidate: MemoryAdmissionCandidate,
	policy: MemoryAdmissionPolicy = DEFAULT_MEMORY_ADMISSION_POLICY,
	nowMs = Date.now(),
): MemoryAdmissionVerdict {
	const scan = detectMemoryAdversarialContent(`${candidate.key}\n${candidate.content}`);
	if (scan.blocked) {
		const tags = [...scan.credentialHits, ...scan.injectionHits].join(",");
		return { decision: "reject", reason: `adversarial content rejected (${tags})`, scan };
	}
	if (!candidate.key.trim() || !candidate.content.trim()) {
		return { decision: "abstain", reason: "empty key or content", scan };
	}
	if (candidate.abstained === true) {
		return { decision: "abstain", reason: "candidate explicitly abstained", scan };
	}
	if (candidate.provenance === "untrusted_observation") {
		const label =
			candidate.category === "RULE" ? "untrusted policy write forbidden" : "untrusted observation rejected";
		return { decision: "reject", reason: label, scan };
	}
	if (candidate.provenance !== "user_explicit" && candidate.provenance !== "verified_execution") {
		return { decision: "reject", reason: "unknown or forged provenance rejected", scan };
	}
	if (candidate.category === "RULE" && candidate.provenance !== "user_explicit") {
		return { decision: "reject", reason: "RULE slot requires user_explicit provenance", scan };
	}
	if (candidate.confidence !== undefined) {
		const validRange =
			Number.isFinite(candidate.confidence) && candidate.confidence >= 0 && candidate.confidence <= 1;
		const validMin = Number.isFinite(policy.minConfidence);
		if (!validRange || !validMin || candidate.confidence < policy.minConfidence) {
			return {
				decision: "abstain",
				reason:
					validRange && validMin
						? `confidence ${candidate.confidence.toFixed(2)} below ${policy.minConfidence.toFixed(2)}`
						: "non-finite or out-of-range confidence",
				scan,
			};
		}
	}
	if (candidate.category !== "RULE") {
		const hasReceipt =
			typeof candidate.verifierReceiptSha === "string" && SHA_HEX_RE.test(candidate.verifierReceiptSha.trim());
		const hasCommit = typeof candidate.commitSha === "string" && SHA_HEX_RE.test(candidate.commitSha.trim());
		const exitZero = candidate.verifyExitCode === 0;
		if (!hasReceipt || !hasCommit || !exitZero) {
			return {
				decision: "abstain",
				reason: "verified_receipt_only requires commitSha, verifierReceiptSha, and verifyExitCode === 0",
				scan,
			};
		}
	}
	const safeMaxTtl =
		Number.isFinite(policy.maxTtlMs) && policy.maxTtlMs >= 1
			? Math.trunc(policy.maxTtlMs)
			: DEFAULT_MEMORY_ADMISSION_POLICY.maxTtlMs;
	const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
	const ttlMs =
		candidate.ttlMs !== undefined && Number.isFinite(candidate.ttlMs) && candidate.ttlMs >= 1
			? Math.min(Math.trunc(candidate.ttlMs), safeMaxTtl)
			: safeMaxTtl;
	return {
		decision: "admit",
		reason: candidate.category === "RULE" ? "user_explicit rule admitted" : "verified receipt fact admitted",
		scan,
		expiresAt: safeNowMs + ttlMs,
	};
}
