import { createHash } from "node:crypto";
import { ProtocolValidationError } from "./validation.ts";

export const CANONICAL_PATCH_IR_VERSION = "omk.canonical-patch-ir.v1" as const;

export type ModelMorphFamily = "codex" | "claude-glm-kimi" | "qwen-deepseek";

export type PatchDialect = "v4a-apply-patch" | "str-replace" | "search-replace-fence";

export interface CanonicalReplaceOp {
	readonly kind: "replace";
	readonly path: string;
	readonly oldText: string;
	readonly newText: string;
	readonly anchorLine?: number;
	readonly fuzzyIndent?: boolean;
}

export interface CanonicalCreateOp {
	readonly kind: "create";
	readonly path: string;
	readonly content: string;
}

export interface CanonicalDeleteOp {
	readonly kind: "delete";
	readonly path: string;
}

export interface CanonicalRenameOp {
	readonly kind: "rename";
	readonly path: string;
	readonly toPath: string;
}

export type CanonicalPatchOp = CanonicalReplaceOp | CanonicalCreateOp | CanonicalDeleteOp | CanonicalRenameOp;

export interface CanonicalPatchIR {
	readonly schemaVersion: typeof CANONICAL_PATCH_IR_VERSION;
	readonly sourceDialect: PatchDialect;
	readonly operations: readonly CanonicalPatchOp[];
	readonly digest: string;
}

const VALID_DIALECTS: ReadonlySet<string> = new Set<PatchDialect>([
	"v4a-apply-patch",
	"str-replace",
	"search-replace-fence",
]);

function normalizePatchPath(rawPath: string): string {
	const trimmed = rawPath.trim().replace(/\\/g, "/");
	if (trimmed.length === 0 || trimmed.includes("\0")) {
		throw new ProtocolValidationError("CanonicalPatchIR path must be a non-empty string without null bytes");
	}
	if (trimmed.startsWith("/") || trimmed.startsWith("~/") || trimmed === "~" || /^[A-Za-z]:(?:\/|$)/.test(trimmed)) {
		throw new ProtocolValidationError(`CanonicalPatchIR path must be workspace-relative: ${rawPath}`);
	}
	const parts = trimmed.split("/");
	if (parts.some((segment) => segment === "..")) {
		throw new ProtocolValidationError(`CanonicalPatchIR path must not traverse parent directories: ${rawPath}`);
	}
	const normalized = trimmed.replace(/^(?:\.\/)+/, "");
	if (normalized.split("/").some((segment) => segment.toLowerCase() === ".git")) {
		throw new ProtocolValidationError(`CanonicalPatchIR path must not target .git metadata: ${rawPath}`);
	}
	return normalized;
}

function validateOperation(raw: unknown, index: number): CanonicalPatchOp {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new ProtocolValidationError(`CanonicalPatchIR operation[${index}] must be an object`);
	}
	const op = raw as Record<string, unknown>;
	const kind = op.kind;
	if (typeof op.path !== "string") {
		throw new ProtocolValidationError(`CanonicalPatchIR operation[${index}].path must be a string`);
	}
	const path = normalizePatchPath(op.path);

	if (kind === "replace") {
		if (typeof op.oldText !== "string" || typeof op.newText !== "string") {
			throw new ProtocolValidationError(`CanonicalPatchIR replace[${index}] requires string oldText and newText`);
		}
		if (op.anchorLine !== undefined && (!Number.isInteger(op.anchorLine) || (op.anchorLine as number) < 1)) {
			throw new ProtocolValidationError(`CanonicalPatchIR replace[${index}].anchorLine must be a positive integer`);
		}
		if (op.fuzzyIndent !== undefined && typeof op.fuzzyIndent !== "boolean") {
			throw new ProtocolValidationError(`CanonicalPatchIR replace[${index}].fuzzyIndent must be a boolean`);
		}
		return {
			kind: "replace",
			path,
			oldText: op.oldText,
			newText: op.newText,
			...(op.anchorLine !== undefined ? { anchorLine: op.anchorLine as number } : {}),
			...(op.fuzzyIndent !== undefined ? { fuzzyIndent: op.fuzzyIndent as boolean } : {}),
		};
	}

	if (kind === "create") {
		if (typeof op.content !== "string") {
			throw new ProtocolValidationError(`CanonicalPatchIR create[${index}] requires string content`);
		}
		return { kind: "create", path, content: op.content };
	}

	if (kind === "delete") {
		return { kind: "delete", path };
	}

	if (kind === "rename") {
		if (typeof op.toPath !== "string") {
			throw new ProtocolValidationError(`CanonicalPatchIR rename[${index}] requires string toPath`);
		}
		return { kind: "rename", path, toPath: normalizePatchPath(op.toPath) };
	}

	throw new ProtocolValidationError(`CanonicalPatchIR operation[${index}] has unsupported kind: ${String(kind)}`);
}

export function computeCanonicalPatchDigest(operations: readonly CanonicalPatchOp[]): string {
	const hash = createHash("sha256");
	for (const op of operations) {
		hash.update(op.kind);
		hash.update("\0");
		hash.update(op.path);
		hash.update("\0");
		if (op.kind === "replace") {
			hash.update(op.oldText);
			hash.update("\0");
			hash.update(op.newText);
			hash.update("\0");
			hash.update(String(op.anchorLine ?? ""));
		} else if (op.kind === "create") {
			hash.update(op.content);
		} else if (op.kind === "rename") {
			hash.update(op.toPath);
		}
		hash.update("\n");
	}
	return hash.digest("hex").slice(0, 16);
}

export function createCanonicalPatchIR(
	sourceDialect: PatchDialect,
	operations: readonly CanonicalPatchOp[],
): CanonicalPatchIR {
	if (!VALID_DIALECTS.has(sourceDialect)) {
		throw new ProtocolValidationError(`Unsupported patch dialect: ${String(sourceDialect)}`);
	}
	if (!Array.isArray(operations) || operations.length === 0) {
		throw new ProtocolValidationError("CanonicalPatchIR requires at least one operation");
	}
	const validated = operations.map((op, index) => validateOperation(op, index));
	return {
		schemaVersion: CANONICAL_PATCH_IR_VERSION,
		sourceDialect,
		operations: validated,
		digest: computeCanonicalPatchDigest(validated),
	};
}

export function parseCanonicalPatchIR(raw: unknown): CanonicalPatchIR {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new ProtocolValidationError("CanonicalPatchIR payload must be an object");
	}
	const obj = raw as Record<string, unknown>;
	if (obj.schemaVersion !== CANONICAL_PATCH_IR_VERSION) {
		throw new ProtocolValidationError(`Unsupported CanonicalPatchIR schemaVersion: ${String(obj.schemaVersion)}`);
	}
	if (typeof obj.sourceDialect !== "string" || !VALID_DIALECTS.has(obj.sourceDialect)) {
		throw new ProtocolValidationError(`Invalid CanonicalPatchIR sourceDialect: ${String(obj.sourceDialect)}`);
	}
	if (!Array.isArray(obj.operations) || obj.operations.length === 0) {
		throw new ProtocolValidationError("CanonicalPatchIR.operations must be a non-empty array");
	}
	const ir = createCanonicalPatchIR(obj.sourceDialect as PatchDialect, obj.operations as CanonicalPatchOp[]);
	if (typeof obj.digest === "string" && obj.digest.length > 0 && obj.digest !== ir.digest) {
		throw new ProtocolValidationError("CanonicalPatchIR digest does not match operations");
	}
	return ir;
}

/** Deterministic hunk descriptors (`path:start-end`) for EditThrashIndex telemetry. */
export function canonicalPatchTouchedHunks(ir: CanonicalPatchIR): string[] {
	return ir.operations.map((op) => {
		if (op.kind === "replace") {
			const span = Math.max(1, op.oldText.split("\n").length);
			if (op.anchorLine !== undefined) {
				return `${op.path}:${op.anchorLine}-${op.anchorLine + span - 1}`;
			}
			const sig = createHash("sha256").update(op.oldText.trim()).digest("hex").slice(0, 8);
			return `${op.path}:sig-${sig}`;
		}
		if (op.kind === "rename") {
			return `${op.path}->${op.toPath}:rename`;
		}
		return `${op.path}:${op.kind}`;
	});
}
