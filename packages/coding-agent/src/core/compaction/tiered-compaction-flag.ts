export const TIERED_COMPACTION_ENV = "OMK_TIERED_COMPACTION";

export function isTieredCompactionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const explicit = env[TIERED_COMPACTION_ENV]?.trim().toLowerCase();
	if (explicit === "0" || explicit === "false" || explicit === "off") return false;
	if (explicit === "1" || explicit === "true" || explicit === "on") return true;
	return env.OMK_PARETO_HARNESS?.trim() === "1";
}
