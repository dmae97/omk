import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ExtensionContext } from "../types.ts";

const execFileAsync = promisify(execFile);

function resolveAuditScript(): string | undefined {
	const agentDir = process.env.OMK_CODING_AGENT_DIR || join(homedir(), ".omk", "agent");
	const candidate = join(agentDir, "skills", "omk-metacog", "scripts", "audit.py");
	return existsSync(candidate) ? candidate : undefined;
}

/** `/metacog audit <path>`: runs the user's audit script on the file and reports its verdict. */
export async function runMetacogAudit(path: string, ctx: ExtensionContext): Promise<void> {
	const script = resolveAuditScript();
	if (!script) {
		ctx.ui.notify("omk-metacog audit.py not found.", "warning");
		return;
	}
	const target = resolve(ctx.cwd, path);
	if (!existsSync(target)) {
		ctx.ui.notify(`Target not found: ${target}`, "warning");
		return;
	}
	try {
		const { stdout } = await execFileAsync("python3", [script, target, "--format", "json"], {
			timeout: 15_000,
		});
		const rep = JSON.parse(stdout);
		const cal = rep.calibration?.calibratedConfidence ?? "n/a";
		ctx.ui.notify(
			`Metacog audit [${rep.verdict}] overall=${rep.overall} calConf=${cal} findings=${rep.findings?.length ?? 0} unknowns=${rep.unknowns?.length ?? 0}`,
			rep.verdict === "hold" ? "warning" : "info",
		);
	} catch (err) {
		ctx.ui.notify(`Metacog audit failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
	}
}
