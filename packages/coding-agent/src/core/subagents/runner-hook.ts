/**
 * Dependency-inversion hook for the default session-backed subagent runner.
 *
 * Breaks the static/dynamic import cycle between `resource-loader.ts` ->
 * `extensions/builtin/native-subagents.ts` and `sdk.ts`.
 */

import type { Api, Model, ThinkingLevel } from "omk-ai";
import type { ModelRegistry } from "../model-registry.ts";
import type { SubagentRunner } from "./types.ts";

export interface DefaultSubagentRunnerHost {
	readonly getModel: () => Model<Api> | undefined;
	readonly getThinkingLevel?: () => ThinkingLevel | undefined;
	readonly modelRegistry: ModelRegistry;
	readonly agentDir?: string;
}

export type DefaultSubagentRunnerFactory = (host: DefaultSubagentRunnerHost) => SubagentRunner;

let registeredFactory: DefaultSubagentRunnerFactory | undefined;

export function registerDefaultSubagentRunnerFactory(factory: DefaultSubagentRunnerFactory): void {
	registeredFactory = factory;
}

export function getDefaultSubagentRunnerFactory(): DefaultSubagentRunnerFactory | undefined {
	return registeredFactory;
}
