import { existsSync } from "fs";
import { basename, join } from "path";

function resolveSourceOrDistAssetDir(packageDir: string, sourceSegments: readonly string[]): string {
	const sourceAssetDir = join(packageDir, "src", ...sourceSegments);
	if (existsSync(sourceAssetDir)) {
		return sourceAssetDir;
	}
	const distAssetDir = join(packageDir, "dist", ...sourceSegments);
	if (basename(packageDir) === "dist" && !existsSync(distAssetDir)) {
		// Standalone builds also copy package metadata into dist beside the Node assets.
		const entryAssetDir = join(packageDir, ...sourceSegments);
		if (existsSync(entryAssetDir)) return entryAssetDir;
	}
	return distAssetDir;
}

export function resolvePackageAssetDir(
	packageDir: string,
	binarySubdir: string,
	sourceSegments: readonly string[],
	options: { preferBinaryLayout?: boolean } = {},
): string {
	const sourceAssetDir = resolveSourceOrDistAssetDir(packageDir, sourceSegments);
	if (!options.preferBinaryLayout) {
		return sourceAssetDir;
	}

	const binaryAssetDir = join(packageDir, binarySubdir);
	if (existsSync(binaryAssetDir) || !existsSync(sourceAssetDir)) {
		return binaryAssetDir;
	}
	return sourceAssetDir;
}
