export const MAX_PARALLEL_WRITE_COUPLING = 0.25;

export interface FileDependencyNode {
	readonly path: string;
	readonly imports: readonly string[];
	readonly symbols?: readonly string[];
}

export interface CouplingGateInput {
	readonly nodes: readonly FileDependencyNode[];
	readonly maxCoupling?: number;
}

export interface CouplingGateDecision {
	readonly allowedParallelWrite: boolean;
	readonly couplingDensity: number;
	readonly threshold: number;
	readonly vertexCount: number;
	readonly sharedEdgeCount: number;
	readonly sharedDependencies: readonly string[];
	readonly downgradedTopology: "parallel" | "sequential";
	readonly reason: string;
}

function normalizePath(raw: string): string {
	return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function isInternalDependency(spec: string): boolean {
	const trimmed = spec.trim();
	if (trimmed.length === 0) return false;
	if (trimmed.startsWith("node:")) return false;
	return trimmed.startsWith(".") || trimmed.startsWith("/") || trimmed.includes("/") || trimmed.startsWith("crate::");
}

function canonicalDepKey(spec: string): string {
	return spec
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/\.[cm]?[jt]sx?$/, "");
}

/**
 * Coupling-Density (rho) parallel write gate for AdaptOrch WPL.
 * Computes rho = |E_shared| / |V| across target files' import/symbol dependency graph.
 * When rho >= maxCoupling (default 0.25), parallel write subagent spawn is blocked
 * and downgraded to a single sequential lane to avoid merge-conflict token waste.
 */
export function evaluateParallelWriteCoupling(input: CouplingGateInput): CouplingGateDecision {
	const threshold =
		typeof input.maxCoupling === "number" && Number.isFinite(input.maxCoupling) && input.maxCoupling > 0
			? input.maxCoupling
			: MAX_PARALLEL_WRITE_COUPLING;

	const uniqueNodes = new Map<string, FileDependencyNode>();
	for (const node of input.nodes) {
		const path = normalizePath(node.path);
		if (path.length === 0) continue;
		uniqueNodes.set(path, {
			path,
			imports: node.imports
				.filter(isInternalDependency)
				.map(canonicalDepKey)
				.filter((item) => item.length > 0),
			symbols: (node.symbols ?? []).map((s) => s.trim()).filter((s) => s.length > 0),
		});
	}

	const vertices = [...uniqueNodes.values()];
	const vertexCount = vertices.length;
	if (vertexCount <= 1) {
		return {
			allowedParallelWrite: true,
			couplingDensity: 0,
			threshold,
			vertexCount,
			sharedEdgeCount: 0,
			sharedDependencies: [],
			downgradedTopology: "parallel",
			reason: "single_or_empty_target_set",
		};
	}

	const vertexStems = new Map<string, string>();
	for (const v of vertices) {
		vertexStems.set(canonicalDepKey(v.path), v.path);
	}

	const depConsumers = new Map<string, Set<string>>();
	const coupledPairs = new Set<string>();
	const sharedDeps = new Set<string>();

	const recordPair = (a: string, b: string, dep: string): void => {
		if (a === b) return;
		const key = a < b ? `${a}\0${b}` : `${b}\0${a}`;
		coupledPairs.add(key);
		sharedDeps.add(dep);
	};

	for (const node of vertices) {
		for (const imp of node.imports) {
			const directTarget = vertexStems.get(imp);
			if (directTarget && directTarget !== node.path) {
				recordPair(node.path, directTarget, imp);
			}
			let consumers = depConsumers.get(`imp:${imp}`);
			if (!consumers) {
				consumers = new Set();
				depConsumers.set(`imp:${imp}`, consumers);
			}
			consumers.add(node.path);
		}
		for (const sym of node.symbols ?? []) {
			let consumers = depConsumers.get(`sym:${sym}`);
			if (!consumers) {
				consumers = new Set();
				depConsumers.set(`sym:${sym}`, consumers);
			}
			consumers.add(node.path);
		}
	}

	for (const [depKey, consumers] of depConsumers) {
		if (consumers.size < 2) continue;
		const list = [...consumers].sort();
		const label = depKey.slice(4);
		for (let i = 0; i < list.length; i += 1) {
			for (let j = i + 1; j < list.length; j += 1) {
				recordPair(list[i], list[j], label);
			}
		}
	}

	const sharedEdgeCount = coupledPairs.size;
	const couplingDensity = Number((sharedEdgeCount / vertexCount).toFixed(4));
	const allowedParallelWrite = couplingDensity < threshold;

	return {
		allowedParallelWrite,
		couplingDensity,
		threshold,
		vertexCount,
		sharedEdgeCount,
		sharedDependencies: [...sharedDeps].sort(),
		downgradedTopology: allowedParallelWrite ? "parallel" : "sequential",
		reason: allowedParallelWrite
			? `rho=${couplingDensity} < ${threshold}; parallel write lanes permitted`
			: `rho=${couplingDensity} >= ${threshold} (${sharedEdgeCount}/${vertexCount} shared edges); downgraded to sequential lane`,
	};
}
