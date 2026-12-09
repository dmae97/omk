import {
	formatFrontierHarnessPrompt,
	isFrontierHarnessEnabled,
	resolveFrontierHarness,
} from "../../frontier-harness/index.ts";
import { resolvePromptPreset } from "../../prompt-preset.ts";
import type { ExtensionAPI } from "../types.ts";

export default function promptPreset(omk: ExtensionAPI): void {
	omk.on("before_agent_start", (event, ctx) => {
		const model = ctx.model;
		const preset = resolvePromptPreset(model ? `${model.provider}/${model.id}` : undefined);
		let systemPrompt = event.systemPrompt;
		if (preset && !systemPrompt.includes(`<model_preset id="${preset.id}">`)) {
			systemPrompt = `${systemPrompt}\n\n<model_preset id="${preset.id}">\n${preset.guidelines.map((line) => `- ${line}`).join("\n")}\n</model_preset>`;
		}
		if (isFrontierHarnessEnabled()) {
			const frontier = resolveFrontierHarness(model);
			if (frontier) {
				systemPrompt = formatFrontierHarnessPrompt(frontier, systemPrompt);
			}
		}
		return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
	});
}
