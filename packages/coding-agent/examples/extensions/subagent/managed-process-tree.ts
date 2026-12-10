import { type ChildProcess, spawn } from "node:child_process";

/** EPERM and other observation errors cannot prove that a group is gone. */
export function processGroupState(pid: number): "alive" | "gone" | "unknown" {
	if (process.platform === "win32" || pid < 1) return "gone";
	try {
		process.kill(-pid, 0);
		return "alive";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH" ? "gone" : "unknown";
	}
}

/** Requests termination, never confirms it. Only signal the child owned by this invocation. */
export function signalProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL", processGroup: boolean): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (process.platform === "win32" && signal === "SIGKILL") {
		try {
			const killer = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			});
			killer.on("error", () => {});
			killer.unref();
			return;
		} catch {
			// Fall back to the owned direct child, without claiming descendant containment.
		}
	}
	try {
		if (process.platform === "win32") child.kill(signal);
		else process.kill(processGroup ? -pid : pid, signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			/* Termination remains unconfirmed. */
		}
	}
}

export interface ProcessGroupReclaimProof {
	readonly confirmedDead: boolean;
	readonly escalation: "none" | "SIGTERM" | "SIGKILL";
}

/**
 * SIGTERM the group, escalate to SIGKILL after graceMs, and report confirmedDead only when
 * kill(-pgid, 0) returns ESRCH. EPERM, Windows, or a group still alive after verifyMs prove nothing.
 */
export async function reclaimProcessGroup(
	pgid: number,
	options: { readonly graceMs?: number; readonly verifyMs?: number; readonly pollMs?: number } = {},
): Promise<ProcessGroupReclaimProof> {
	if (process.platform === "win32" || pgid < 1) return { confirmedDead: false, escalation: "none" };
	const pollMs = options.pollMs ?? 25;
	let escalation: ProcessGroupReclaimProof["escalation"] = "none";
	for (const [signal, waitMs] of [
		["SIGTERM", options.graceMs ?? 1_500],
		["SIGKILL", options.verifyMs ?? 2_000],
	] as const) {
		const state = processGroupState(pgid);
		if (state === "gone") return { confirmedDead: true, escalation };
		// Only signal a group observed alive: an existing group id cannot be reused by another process.
		if (state === "unknown") return { confirmedDead: false, escalation };
		try {
			process.kill(-pgid, signal);
			escalation = signal;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return { confirmedDead: true, escalation };
			return { confirmedDead: false, escalation };
		}
		const deadline = performance.now() + waitMs;
		while (performance.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, pollMs));
			if (processGroupState(pgid) === "gone") return { confirmedDead: true, escalation };
		}
	}
	return { confirmedDead: processGroupState(pgid) === "gone", escalation };
}
