/** Minimum Node.js version; keep in sync with package.json "engines.node". */
export const MIN_NODE = [22, 19, 0] as const;

export function nodeVersionOk(version: string): boolean {
	const parts = version.split(".").map((part) => Number.parseInt(part, 10));
	for (let index = 0; index < MIN_NODE.length; index++) {
		if ((parts[index] ?? 0) !== MIN_NODE[index]) return (parts[index] ?? 0) > MIN_NODE[index];
	}
	return true;
}
