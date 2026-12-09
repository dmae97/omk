/**
 * Curated per-family frontier harness profiles (14 families: 6 paid-frontier + 8 China).
 *
 * Thin merge registry combining paid-frontier and Chinese model family tables.
 */
import { CHINA_FRONTIER_HARNESS_PROFILES } from "./frontier-harness-profiles-cn.ts";
import { PAID_FRONTIER_HARNESS_PROFILES } from "./frontier-harness-profiles-paid.ts";
import type { FrontierFamilyId, FrontierHarnessProfile } from "./frontier-harness-types.ts";

export const FRONTIER_HARNESS_PROFILES: Readonly<Record<FrontierFamilyId, FrontierHarnessProfile>> = {
	...PAID_FRONTIER_HARNESS_PROFILES,
	...CHINA_FRONTIER_HARNESS_PROFILES,
};
