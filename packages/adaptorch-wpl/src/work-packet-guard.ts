/**
 * Pre-tool Work Packet scope guard (AutoHarness / Guardrail zero-tolerance).
 *
 * Pure boundary evaluator enforcing `allowed_paths`, `forbidden_globs`,
 * `max_turns`, and `max_wall_sec` before tool calls reach the OS sandbox.
 */

export interface WorkPacketScopePolicy {
	readonly allowed_paths?: readonly string[];
	readonly forbidden_globs?: readonly string[];
	readonly max_turns?: number;
	readonly max_wall_sec?: number;
}

export interface WorkPacketGuardRequest {
	readonly toolName: string;
	readonly targetPaths: readonly string[];
	readonly isMutating: boolean;
	readonly turnsElapsed: number;
	readonly wallSecElapsed: number;
}

export type WorkPacketGuardViolationKind =
	| "max_turns_exceeded"
	| "max_wall_sec_exceeded"
	| "forbidden_glob"
	| "outside_allowed_paths"
	| "path_traversal";

export interface WorkPacketGuardVerdict {
	readonly allowed: boolean;
	readonly violation?: WorkPacketGuardViolationKind;
	readonly matchedPath?: string;
	readonly matchedRule?: string;
	readonly reason: string;
}

function normalizePosix(raw: string): string {
	const parts = raw
		.replace(/\\/g, "/")
		.split("/")
		.filter((seg) => seg.length > 0 && seg !== ".");
	return parts.join("/");
}

function hasTraversal(raw: string): boolean {
	if (raw.includes("\0")) return true;
	const normalized = raw.replace(/\\/g, "/");
	return normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..");
}

function globToRegExp(glob: string): RegExp {
	const norm = normalizePosix(glob);
	let pattern = "^";
	for (let i = 0; i < norm.length; i += 1) {
		const ch = norm[i];
		const next = norm[i + 1];
		if (ch === "*" && next === "*") {
			if (norm[i + 2] === "/") {
				pattern += "(?:.*/)?";
				i += 2;
			} else {
				pattern += ".*";
				i += 1;
			}
		} else if (ch === "*") {
			pattern += "[^/]*";
		} else if (ch === "?") {
			pattern += "[^/]";
		} else if (/[.+^${}()|[\]\\]/.test(ch)) {
			pattern += `\\${ch}`;
		} else {
			pattern += ch;
		}
	}
	return new RegExp(`${pattern}$`);
}

export function pathMatchesWorkPacketPattern(filePath: string, pattern: string): boolean {
	const normPath = normalizePosix(filePath);
	const normPattern = normalizePosix(pattern);
	if (!normPattern) return false;
	if (!normPattern.includes("*") && !normPattern.includes("?")) {
		return normPath === normPattern || normPath.startsWith(`${normPattern}/`);
	}
	return globToRegExp(normPattern).test(normPath);
}

export function evaluateWorkPacketPreToolGuard(
	policy: WorkPacketScopePolicy,
	request: WorkPacketGuardRequest,
): WorkPacketGuardVerdict {
	if (!Number.isFinite(request.turnsElapsed) || request.turnsElapsed < 0) {
		return {
			allowed: false,
			violation: "max_turns_exceeded",
			reason: `Work Packet turn telemetry invalid (${String(request.turnsElapsed)}) before ${request.toolName}.`,
		};
	}
	if (policy.max_turns !== undefined) {
		if (!Number.isFinite(policy.max_turns) || policy.max_turns < 0 || request.turnsElapsed >= policy.max_turns) {
			return {
				allowed: false,
				violation: "max_turns_exceeded",
				reason: `Work Packet turn budget exhausted (${request.turnsElapsed}/${policy.max_turns}) before ${request.toolName}.`,
			};
		}
	}
	if (!Number.isFinite(request.wallSecElapsed) || request.wallSecElapsed < 0) {
		return {
			allowed: false,
			violation: "max_wall_sec_exceeded",
			reason: `Work Packet wall-clock telemetry invalid (${String(request.wallSecElapsed)}) before ${request.toolName}.`,
		};
	}
	if (policy.max_wall_sec !== undefined) {
		if (
			!Number.isFinite(policy.max_wall_sec) ||
			policy.max_wall_sec < 0 ||
			request.wallSecElapsed >= policy.max_wall_sec
		) {
			return {
				allowed: false,
				violation: "max_wall_sec_exceeded",
				reason: `Work Packet wall-clock budget exhausted (${Math.round(request.wallSecElapsed)}s/${policy.max_wall_sec}s) before ${request.toolName}.`,
			};
		}
	}

	const forbidden = policy.forbidden_globs ?? [];
	const allowed = policy.allowed_paths;

	for (const rawPath of request.targetPaths) {
		if (hasTraversal(rawPath)) {
			return {
				allowed: false,
				violation: "path_traversal",
				matchedPath: rawPath,
				reason: `Tool ${request.toolName} refused: path "${rawPath}" escapes workspace boundary.`,
			};
		}
		const normPath = normalizePosix(rawPath);
		for (const glob of forbidden) {
			if (pathMatchesWorkPacketPattern(normPath, glob)) {
				return {
					allowed: false,
					violation: "forbidden_glob",
					matchedPath: normPath,
					matchedRule: glob,
					reason: `Tool ${request.toolName} refused: path "${normPath}" matches forbidden_globs rule "${glob}".`,
				};
			}
		}
		if (request.isMutating && allowed !== undefined) {
			const permitted = allowed.some((rule) => pathMatchesWorkPacketPattern(normPath, rule));
			if (!permitted) {
				return {
					allowed: false,
					violation: "outside_allowed_paths",
					matchedPath: normPath,
					reason: `Tool ${request.toolName} refused: mutating path "${normPath}" is outside allowed_paths [${allowed.join(", ")}].`,
				};
			}
		}
	}

	return { allowed: true, reason: "within Work Packet scope" };
}
