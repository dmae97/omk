import { getModels, getProviders } from "omk-ai";
import { describe, expect, it } from "vitest";
import { isDeepSeekHarnessModel } from "../src/core/deepseek-harness.ts";
import {
	FRONTIER_FAMILIES,
	FRONTIER_HARNESS_PROFILES,
	formatFrontierHarnessPrompt,
	isExcludedNonCodingLeaf,
	normalizeFrontierLeafId,
	resolveEffectiveFrontierPruning,
	resolveFrontierFamily,
	resolveFrontierModelTier,
} from "../src/core/frontier-harness/index.ts";
import { PROMPT_PRESET_IDS, resolvePromptPreset } from "../src/core/prompt-preset.ts";

function allCatalogModels() {
	return getProviders().flatMap((provider) => getModels(provider));
}

describe("Paid frontier and Chinese model catalog coverage", () => {
	const models = allCatalogModels();

	it("covers all 14 frontier families and all 14 prompt presets against live omk-ai models", () => {
		const byFamily = new Map<string, number>();
		const byPreset = new Map<string, number>();
		const tiers = new Set<string>();

		for (const model of models) {
			const family = resolveFrontierFamily(model);
			if (family) {
				byFamily.set(family, (byFamily.get(family) ?? 0) + 1);
				tiers.add(resolveFrontierModelTier(model));
				const pruning = resolveEffectiveFrontierPruning(FRONTIER_HARNESS_PROFILES[family], model);
				expect(pruning.headCodePoints + pruning.tailCodePoints).toBeLessThan(pruning.minCodePoints);
			}
			const preset = resolvePromptPreset(`${model.provider}/${model.id}`);
			if (preset) {
				byPreset.set(preset.id, (byPreset.get(preset.id) ?? 0) + 1);
			}
		}

		for (const family of FRONTIER_FAMILIES) {
			expect(byFamily.get(family) ?? 0, `frontier family ${family}`).toBeGreaterThan(0);
		}
		for (const presetId of PROMPT_PRESET_IDS) {
			expect(byPreset.get(presetId) ?? 0, `prompt preset ${presetId}`).toBeGreaterThan(0);
		}
		expect([...tiers].sort()).toEqual(["coding", "fast", "flagship", "reasoning"]);
	});

	it("never misclassifies DeepSeek or excluded non-coding models and dedupes preset + frontier blocks", () => {
		for (const model of models) {
			const fullId = `${model.provider}/${model.id}`;
			const preset = resolvePromptPreset(fullId);
			const family = resolveFrontierFamily(model);

			if (isDeepSeekHarnessModel(model)) {
				expect(preset, `DeepSeek model must not get prompt preset: ${fullId}`).toBeUndefined();
				expect(family, `DeepSeek model must resolve to deepseek family: ${fullId}`).toBe("deepseek");
			}
			if (isExcludedNonCodingLeaf(normalizeFrontierLeafId(model.id))) {
				expect(family, `excluded non-coding model in frontier harness: ${fullId}`).toBeUndefined();
				expect(preset, `excluded non-coding model in prompt preset: ${fullId}`).toBeUndefined();
			}
		}

		for (const family of FRONTIER_FAMILIES) {
			const profile = FRONTIER_HARNESS_PROFILES[family];
			const markers = profile.skipFullBlockIfPromptContains ?? [];
			expect(markers.length, `dedupe marker for ${family}`).toBeGreaterThan(0);
			for (const marker of markers) {
				const base = `BASE\n\n${marker}\n- existing rule\n</model_preset>`;
				const out = formatFrontierHarnessPrompt(profile, base);
				for (const line of profile.guidelines) {
					if (line === profile.compactRuntimeNote) continue;
					expect(out, `${family} duplicated full guideline with ${marker}`).not.toContain(`- ${line}`);
				}
			}
		}
	});
});
