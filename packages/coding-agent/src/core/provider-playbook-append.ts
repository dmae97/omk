import { devinPlaybookAppendForProvider } from "./devin-harness.ts";
import { type FrontierModelRef, loadFrontierPlaybookAppend } from "./frontier-harness/index.ts";
import { grokPlaybookAppendForProvider } from "./grok-playbook.ts";

export function resolveProviderPlaybookAppend(model: FrontierModelRef | undefined): string | undefined {
	return (
		grokPlaybookAppendForProvider(model?.provider) ??
		devinPlaybookAppendForProvider(model?.provider) ??
		loadFrontierPlaybookAppend(model)
	);
}
