/**
 * Opt-in v3.2 harness extension registry (`OMK_HARNESS_V32=1` or per-feature
 * env flags). Returns an empty array when all flags are unset so G0 default
 * sessions register zero extra handlers and stay byte-identical.
 */

import type { ExtensionFactory } from "./extensions/types.ts";
import { createL1AfterEditExtension, isL1AfterEditEnabled, L1_AFTER_EDIT_ENV } from "./l1-after-edit-trigger.ts";
import {
	createWplPreToolGuardExtension,
	isWplToolGuardEnabled,
	WPL_TOOL_GUARD_ENV,
} from "./wpl-pre-tool-guard-extension.ts";

export interface HarnessV32ExtensionSpec {
	readonly envVar: string;
	readonly isEnabled: (env: NodeJS.ProcessEnv) => boolean;
	readonly create: (env: NodeJS.ProcessEnv, cwd: string) => ExtensionFactory;
}

export const HARNESS_V32_EXTENSION_SPECS: readonly HarnessV32ExtensionSpec[] = Object.freeze([
	{
		envVar: L1_AFTER_EDIT_ENV,
		isEnabled: isL1AfterEditEnabled,
		create: (env) => createL1AfterEditExtension({ env }),
	},
	{
		envVar: WPL_TOOL_GUARD_ENV,
		isEnabled: isWplToolGuardEnabled,
		create: (env, cwd) => createWplPreToolGuardExtension({ env, cwd }),
	},
]);

export function collectHarnessV32Extensions(
	env: NodeJS.ProcessEnv = process.env,
	cwd: string = process.cwd(),
): ExtensionFactory[] {
	const factories: ExtensionFactory[] = [];
	for (const spec of HARNESS_V32_EXTENSION_SPECS) {
		if (spec.isEnabled(env)) factories.push(spec.create(env, cwd));
	}
	return factories;
}
