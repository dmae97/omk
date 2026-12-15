/**
 * Opt-in Work Packet Pre-Tool Guard extension (`OMK_WPL_TOOL_GUARD=1` or
 * `OMK_HARNESS_V32=1`). Enforces `allowed_paths`, `forbidden_globs`,
 * `max_turns`, and `max_wall_sec` in `tool_call` BEFORE hitting the OS sandbox.
 * Registers zero handlers when disabled for G0 parity.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "./extensions/types.ts";
import { extractTargetPaths, pathMatches } from "./wpl-scope-paths.ts";

export const WPL_TOOL_GUARD_ENV = "OMK_WPL_TOOL_GUARD";
export const WPL_POLICY_PATH_ENV = "OMK_WPL_POLICY_PATH";
export const HARNESS_WPL_GUARD_EVENT = "omk:harness:wpl_guard_blocked";

const MUTATING_TOOLS = new Set(["edit", "write", "apply_patch", "str_replace", "bash"]);

export interface WplRuntimeScopePolicy {
	readonly allowed_paths?: readonly string[];
	readonly forbidden_globs?: readonly string[];
	readonly max_turns?: number;
	readonly max_wall_sec?: number;
}

export function isWplToolGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[WPL_TOOL_GUARD_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return Boolean(env[WPL_POLICY_PATH_ENV]?.trim()) || env.OMK_HARNESS_V32?.trim() === "1";
}

export function parseWplScopePolicy(raw: unknown): WplRuntimeScopePolicy {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const rec = raw as Record<string, unknown>;
	const toStrings = (v: unknown): string[] | undefined =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
	const toNonNeg = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;
	return {
		...(toStrings(rec.allowed_paths) !== undefined ? { allowed_paths: toStrings(rec.allowed_paths) } : {}),
		...(toStrings(rec.forbidden_globs) !== undefined ? { forbidden_globs: toStrings(rec.forbidden_globs) } : {}),
		...(toNonNeg(rec.max_turns) !== undefined ? { max_turns: toNonNeg(rec.max_turns) } : {}),
		...(toNonNeg(rec.max_wall_sec) !== undefined ? { max_wall_sec: toNonNeg(rec.max_wall_sec) } : {}),
	};
}

export interface LoadedWplPolicy {
	readonly policy: WplRuntimeScopePolicy;
	readonly parseError?: string;
}

function validateWplScopePolicySchema(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "policy must be a JSON object";
	const rec = raw as Record<string, unknown>;
	for (const key of ["allowed_paths", "forbidden_globs"] as const) {
		const val = rec[key];
		if (val !== undefined && (!Array.isArray(val) || val.some((x) => typeof x !== "string" || !x.trim()))) {
			return `${key} must be an array of non-empty strings`;
		}
	}
	for (const key of ["max_turns", "max_wall_sec"] as const) {
		const val = rec[key];
		if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val) || val < 0)) {
			return `${key} must be a finite non-negative number`;
		}
	}
	return undefined;
}

export function loadWplScopePolicyFromDisk(cwd: string, env: NodeJS.ProcessEnv = process.env): LoadedWplPolicy {
	const configured = env[WPL_POLICY_PATH_ENV]?.trim();
	const candidate = configured ? resolve(cwd, configured) : resolve(cwd, ".omk", "work-packet.json");
	if (!existsSync(candidate)) {
		if (configured) {
			return { policy: {}, parseError: `configured Work Packet policy not found at ${candidate}` };
		}
		return { policy: { forbidden_globs: [".git/hooks/**", ".git/config"] } };
	}
	try {
		const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
		const schemaError = validateWplScopePolicySchema(parsed);
		if (schemaError) {
			return { policy: {}, parseError: `invalid Work Packet policy schema at ${candidate}: ${schemaError}` };
		}
		return { policy: parseWplScopePolicy(parsed) };
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return { policy: {}, parseError: `malformed Work Packet policy at ${candidate}: ${msg}` };
	}
}

export interface WplPreToolGuardOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly cwd?: string;
	readonly policy?: WplRuntimeScopePolicy;
	readonly nowMs?: () => number;
}

export function createWplPreToolGuardExtension(options: WplPreToolGuardOptions = {}): ExtensionFactory {
	const env = options.env ?? process.env;
	return (omk: ExtensionAPI) => {
		if (!isWplToolGuardEnabled(env)) return;
		const nowMs = options.nowMs ?? Date.now;
		const startedAt = nowMs();
		let turnsElapsed = 0;
		let cachedLoaded: LoadedWplPolicy | undefined = options.policy ? { policy: options.policy } : undefined;

		omk.on("turn_start", () => {
			turnsElapsed += 1;
		});

		omk.on("tool_call", (event, ctx) => {
			const cwd = options.cwd ?? ctx.cwd;
			const loaded = cachedLoaded ?? loadWplScopePolicyFromDisk(cwd, env);
			cachedLoaded = loaded;
			if (loaded.parseError) {
				const reason = `WPL guard fail-closed on ${event.toolName}: ${loaded.parseError}`;
				omk.events.emit(HARNESS_WPL_GUARD_EVENT, { toolName: event.toolName, reason });
				return { block: true, reason };
			}
			const policy = loaded.policy;
			const wallSec = (nowMs() - startedAt) / 1000;

			if (policy.max_turns !== undefined && turnsElapsed > policy.max_turns) {
				const reason = `WPL guard blocked ${event.toolName}: max_turns (${policy.max_turns}) exceeded.`;
				omk.events.emit(HARNESS_WPL_GUARD_EVENT, { toolName: event.toolName, reason });
				return { block: true, reason };
			}
			if (policy.max_wall_sec !== undefined && wallSec >= policy.max_wall_sec) {
				const reason = `WPL guard blocked ${event.toolName}: max_wall_sec (${policy.max_wall_sec}s) exceeded.`;
				omk.events.emit(HARNESS_WPL_GUARD_EVENT, { toolName: event.toolName, reason });
				return { block: true, reason };
			}

			const paths = extractTargetPaths(event.toolName, event.input, cwd);
			const isMutating = MUTATING_TOOLS.has(event.toolName);
			for (const p of paths) {
				if (p.includes("\0") || p.startsWith("..") || p.split("/").includes("..")) {
					const reason = `WPL guard blocked ${event.toolName}: path "${p}" escapes workspace.`;
					omk.events.emit(HARNESS_WPL_GUARD_EVENT, { toolName: event.toolName, path: p, reason });
					return { block: true, reason };
				}
				for (const glob of policy.forbidden_globs ?? []) {
					if (pathMatches(p, glob)) {
						const reason = `WPL guard blocked ${event.toolName}: path "${p}" matches forbidden_globs "${glob}".`;
						omk.events.emit(HARNESS_WPL_GUARD_EVENT, { toolName: event.toolName, path: p, reason });
						return { block: true, reason };
					}
				}
				if (isMutating && policy.allowed_paths !== undefined) {
					const ok = policy.allowed_paths.some((rule) => pathMatches(p, rule));
					if (!ok) {
						const reason = `WPL guard blocked ${event.toolName}: mutating "${p}" outside allowed_paths.`;
						omk.events.emit(HARNESS_WPL_GUARD_EVENT, { toolName: event.toolName, path: p, reason });
						return { block: true, reason };
					}
				}
			}
			return undefined;
		});
	};
}
