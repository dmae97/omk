import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../config.ts";
import {
	computeUnifiedSessionQuota,
	DEFAULT_SESSION_LEASE_TTL_MS,
	defaultIsPidAlive,
	type FleetResourceLimits,
	MultiSessionResourceLedger,
	type UnifiedSessionQuotaDecision,
} from "./multi-session-resource-ledger.ts";

export class FleetResourceBudgetError extends Error {
	readonly code = "fleet_budget_denied";
	readonly decision: UnifiedSessionQuotaDecision;
	constructor(decision: UnifiedSessionQuotaDecision) {
		super(`omk.fleet_budget:${decision.reasons.join(",") || decision.status}`);
		this.name = "FleetResourceBudgetError";
		this.decision = decision;
	}
}

function parsePositiveIntEnv(name: string): number | undefined {
	const raw = process.env[name]?.trim();
	if (!raw) return undefined;
	const n = Number(raw);
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function resolveFleetLimitsFromEnv(): FleetResourceLimits | undefined {
	const maxTotalRssBytes = parsePositiveIntEnv("OMK_FLEET_MAX_RSS_BYTES");
	const maxTotalCpuSlots = parsePositiveIntEnv("OMK_FLEET_MAX_CPU_SLOTS");
	const maxTotalTokens = parsePositiveIntEnv("OMK_FLEET_MAX_TOKENS");
	if (maxTotalRssBytes === undefined && maxTotalCpuSlots === undefined && maxTotalTokens === undefined) {
		return undefined;
	}
	return {
		maxTotalRssBytes: maxTotalRssBytes ?? Number.MAX_SAFE_INTEGER,
		maxTotalCpuSlots: maxTotalCpuSlots ?? Number.MAX_SAFE_INTEGER,
		maxTotalTokens: maxTotalTokens ?? Number.MAX_SAFE_INTEGER,
	};
}

function sanitizeLeaseSessionId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
	return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : `pid-${process.pid}`;
}

/** Serialize cross-process admission (snapshot -> quota check -> heartbeat) with an atomic O_EXCL lockfile. */
function withFleetLock<T>(directory: string, fn: () => T, timeoutMs = 2_000): T {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const lockPath = join(directory, ".fleet.lock");
	const deadline = performance.now() + Math.max(50, timeoutMs);
	const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				writeFileSync(fd, `${process.pid}\n`, "utf8");
			} finally {
				closeSync(fd);
			}
			break;
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
			if (code !== "EEXIST") throw error;
			try {
				const st = statSync(lockPath);
				const rawPid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
				const deadOwner = Number.isInteger(rawPid) && rawPid > 0 && !defaultIsPidAlive(rawPid);
				// wall-clock: cross-process file mtime fallback for stale lockfile recovery.
				if (deadOwner || Date.now() - st.mtimeMs > DEFAULT_SESSION_LEASE_TTL_MS) {
					rmSync(lockPath, { force: true });
					continue;
				}
			} catch {
				continue;
			}
			if (performance.now() >= deadline) throw new Error("fleet ledger lock timeout");
			Atomics.wait(sleepBuf, 0, 0, 5);
		}
	}
	try {
		return fn();
	} finally {
		try {
			unlinkSync(lockPath);
		} catch {
			// Already removed
		}
	}
}

/**
 * Connects a live SessionRunBudget to the file-backed MultiSessionResourceLedger:
 * updates leases on execution/stream completion, enforces fleet limits when configured,
 * and releases the session lease on close.
 */
export class SessionFleetCoordinator {
	private tokensUsed = 0;
	private activeSessionId: string | undefined;
	private activeLedgerDir: string | undefined;

	private ledgerForEnv(): MultiSessionResourceLedger | undefined {
		if (process.env.OMK_FLEET_LEDGER === "0") return undefined;
		const dir = process.env.OMK_FLEET_LEDGER_DIR?.trim() || join(getAgentDir(), "run", "session-leases");
		this.activeLedgerDir = dir;
		return new MultiSessionResourceLedger(dir);
	}

	admitAndHeartbeat(rawSessionId: string | undefined, requestedTokens = 1): UnifiedSessionQuotaDecision | undefined {
		if (!rawSessionId) return undefined;
		const ledger = this.ledgerForEnv();
		if (!ledger) return undefined;
		const sessionId = sanitizeLeaseSessionId(rawSessionId);
		this.activeSessionId = sessionId;
		const limits = resolveFleetLimitsFromEnv();
		const runAdmission = (): UnifiedSessionQuotaDecision | undefined => {
			const nowMs = Date.now();
			let decision: UnifiedSessionQuotaDecision | undefined;
			if (limits) {
				const summary = ledger.snapshot(nowMs);
				decision = computeUnifiedSessionQuota(summary, limits, {
					sessionId,
					requestedCpuSlots: 1,
					requestedTokens: Math.max(1, requestedTokens),
				});
				if (
					decision.status === "deny_budget" ||
					(decision.reasons.includes("fleet.cpu.saturated") && decision.allocatedCpuSlots === 0)
				) {
					throw new FleetResourceBudgetError(decision);
				}
			}
			try {
				ledger.heartbeat({
					sessionId,
					pid: process.pid,
					rssBytes: process.memoryUsage().rss,
					cpuSlots: decision ? Math.max(1, decision.allocatedCpuSlots) : 1,
					tokensUsed: this.tokensUsed,
					...(decision &&
					Number.isFinite(decision.allocatedTokenCap) &&
					decision.allocatedTokenCap < Number.MAX_SAFE_INTEGER
						? { tokenBudgetCap: decision.allocatedTokenCap }
						: {}),
					updatedAtMs: nowMs,
				});
			} catch (error) {
				// With active limits, an unrecorded reservation would allow another session to claim the same capacity.
				if (limits) throw error;
			}
			return decision;
		};
		if (!limits) return runAdmission();
		return withFleetLock(ledger.directory, runAdmission);
	}

	recordStreamUsage(rawSessionId: string | undefined, deltaTokens: number): void {
		if (!rawSessionId || !Number.isFinite(deltaTokens) || deltaTokens <= 0) return;
		this.tokensUsed += Math.floor(deltaTokens);
		const ledger = this.ledgerForEnv();
		if (!ledger) return;
		const sessionId = sanitizeLeaseSessionId(rawSessionId);
		this.activeSessionId = sessionId;
		try {
			ledger.heartbeat({
				sessionId,
				pid: process.pid,
				rssBytes: process.memoryUsage().rss,
				cpuSlots: 1,
				tokensUsed: this.tokensUsed,
				updatedAtMs: Date.now(),
			});
		} catch {
			// Best-effort heartbeat update on stream completion.
		}
	}

	release(rawSessionId?: string): void {
		const sid = rawSessionId ? sanitizeLeaseSessionId(rawSessionId) : this.activeSessionId;
		const dir =
			this.activeLedgerDir ??
			(process.env.OMK_FLEET_LEDGER_DIR?.trim() || join(getAgentDir(), "run", "session-leases"));
		if (!sid) return;
		try {
			new MultiSessionResourceLedger(dir).release(sid);
		} catch {
			// Best-effort lease cleanup on session close.
		}
		this.activeSessionId = undefined;
	}
}
