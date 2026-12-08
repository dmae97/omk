import { type Component, isRenderSettled, releaseRenderCache, renderGeneration } from "omk-tui";
import { disposeComponent, isExpandable } from "../interactive-tool-result.ts";

/**
 * Defers construction of settled historical chat components until first render.
 * Keeps `WindowedContainer` virtual-prefix children allocation-free on `--continue`
 * and `/resume` while materializing on demand for scrolling or `renderAll()`.
 */
export class LazyChatComponent implements Component {
	private materialized: Component | undefined;
	private readonly factory: () => Component;

	constructor(factory: () => Component) {
		this.factory = factory;
	}

	get isMaterialized(): boolean {
		return this.materialized !== undefined;
	}

	get materializedComponent(): Component | undefined {
		return this.materialized;
	}

	isRenderSettled(): boolean {
		return this.materialized ? isRenderSettled(this.materialized) : true;
	}

	getRenderGeneration(): number {
		return this.materialized ? renderGeneration(this.materialized) : 0;
	}

	releaseRenderCache(): void {
		if (this.materialized) releaseRenderCache(this.materialized);
	}

	setExpanded(expanded: boolean): void {
		if (this.materialized && isExpandable(this.materialized)) {
			this.materialized.setExpanded(expanded);
		}
	}

	render(width: number): string[] {
		this.materialized ??= this.factory();
		return this.materialized.render(width);
	}

	invalidate(): void {
		this.materialized?.invalidate();
	}

	dispose(): void {
		if (this.materialized) disposeComponent(this.materialized);
	}
}

export function unwrapMaterializedChild(component: Component): Component | undefined {
	return component instanceof LazyChatComponent ? component.materializedComponent : component;
}
