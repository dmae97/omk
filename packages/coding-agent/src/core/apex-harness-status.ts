/**
 * Opt-in built-in `/harness` inspection command.
 *
 * Automatically enabled when `OMK_HARNESS_PROFILE` is set to a non-`off` value
 * or when `OMK_HARNESS_COMMAND=1`. Opt-out: `OMK_HARNESS_COMMAND=0`.
 * Registers zero tools, injects zero system prompt text, and lazy-loads report
 * dependencies only when invoked so cold startup and G0 hashes stay untouched.
 */

import type { EventBus } from "./event-bus.ts";
import { loadExtensionFromFactory } from "./extensions/loader.ts";
import type { ExtensionAPI, ExtensionFactory, LoadExtensionsResult } from "./extensions/types.ts";

const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);
const ENABLED_VALUES = new Set(["1", "true", "on", "yes"]);
const ACTIVE_PROFILES = new Set(["minimal", "balanced", "apex"]);

export function isApexHarnessCommandEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.OMK_HARNESS_COMMAND?.trim().toLowerCase();
	if (raw && DISABLED_VALUES.has(raw)) return false;
	if (raw && ENABLED_VALUES.has(raw)) return true;
	const profile = env.OMK_HARNESS_PROFILE?.trim().toLowerCase();
	return Boolean(profile && ACTIVE_PROFILES.has(profile));
}

export function createApexHarnessExtension(agentDir?: string): ExtensionFactory {
	return function apexHarnessStatus(omk: ExtensionAPI): void {
		omk.registerCommand("harness", {
			description:
				"Inspect OMK Apex harness profile, discovered subagents, effort telemetry, and token economy savings",
			handler: async (args, ctx) => {
				const { runApexHarnessCommandForSession } = await import("./apex-harness-report.ts");
				const text = runApexHarnessCommandForSession(typeof args === "string" ? args : "", ctx.cwd, agentDir);
				ctx.ui.notify(text, "info");
			},
		});
	};
}

export async function appendApexHarnessExtensionIfEnabled(
	extensionsResult: LoadExtensionsResult,
	cwd: string,
	agentDir: string,
	eventBus: EventBus,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	if (!isApexHarnessCommandEnabled(env)) return;
	const extension = await loadExtensionFromFactory(
		createApexHarnessExtension(agentDir),
		cwd,
		eventBus,
		extensionsResult.runtime,
		"<builtin:apex-harness-status>",
	);
	extensionsResult.extensions.push(extension);
}

export default createApexHarnessExtension();
