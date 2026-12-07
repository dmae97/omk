import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { ResolvedSandboxPath } from "./policy.ts";
import { isWindowsStylePath, stripWindowsExtendedPrefix } from "./policy-paths.ts";

const MACOS_PRIVATE_PREFIX_RE = /^\/private(\/(?:var|tmp|etc)(?:\/|$))/;

function canonicalComparisonForm(value: string, platform: NodeJS.Platform): string {
	const cleaned = stripWindowsExtendedPrefix(value).replace(/\\/g, "/").normalize("NFC");
	if (platform === "win32" || isWindowsStylePath(cleaned)) {
		return cleaned.toLowerCase();
	}
	if (platform === "darwin") {
		return cleaned.replace(MACOS_PRIVATE_PREFIX_RE, "$1").toLowerCase();
	}
	return cleaned;
}

/**
 * Determine whether `absolutePath` involves an actual symlink without false positives
 * from Windows case/extended-prefix normalization or macOS `/var` -> `/private/var`
 * and APFS case-insensitivity.
 */
export function isResolvedPathSymlink(
	absolutePath: string,
	realPath: string,
	platform: NodeJS.Platform = process.platform,
	isDirectSymlink?: boolean,
): boolean {
	if (isDirectSymlink) return true;
	return canonicalComparisonForm(realPath, platform) !== canonicalComparisonForm(absolutePath, platform);
}

export function nearestExistingParent(requestPath: string): string | undefined {
	let current = requestPath;
	while (current !== "/" && current !== "" && current !== ".") {
		if (existsSync(current)) {
			return realpathSync(current);
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return undefined;
}

export function resolveSandboxPath(root: string, requestPath: string): ResolvedSandboxPath {
	if (requestPath.includes("\0")) {
		return {
			requestedPath: requestPath,
			exists: false,
			error: "Path contains a NUL byte.",
		};
	}

	const absolutePath = isAbsolute(requestPath) ? requestPath : resolve(root, requestPath);

	try {
		const real = realpathSync(absolutePath);
		let directSymlink = false;
		try {
			directSymlink = lstatSync(absolutePath).isSymbolicLink();
		} catch {
			// Fall back to canonical path comparison if lstat fails.
		}
		return {
			requestedPath: requestPath,
			exists: true,
			realPath: real,
			nearestExistingParentRealPath: real,
			isSymlink: isResolvedPathSymlink(resolve(absolutePath), real, process.platform, directSymlink),
		};
	} catch {
		const parent = nearestExistingParent(absolutePath);
		return {
			requestedPath: requestPath,
			exists: false,
			nearestExistingParentRealPath: parent,
		};
	}
}
