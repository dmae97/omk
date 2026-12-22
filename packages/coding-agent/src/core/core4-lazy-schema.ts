export const CORE4_LAZY_SCHEMA_ENV = "OMK_CORE4_LAZY_SCHEMA";

/** Core-4 leaves MCP tool schemas out of a request until the model loads their server with `tool_search`. */
export function isCore4LazySchemaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[CORE4_LAZY_SCHEMA_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}
