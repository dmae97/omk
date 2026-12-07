import path from "node:path";

const WIN32_DRIVE_RE = /^[A-Za-z]:(?:[/\\]|$)/;
const WIN32_UNC_EXTENDED_RE = /^\\\\\?\\UNC\\/i;
const WIN32_EXTENDED_RE = /^\\\\\?\\/;

export function stripWindowsExtendedPrefix(value: string): string {
	if (WIN32_UNC_EXTENDED_RE.test(value)) {
		return `\\\\${value.slice(8)}`;
	}
	if (WIN32_EXTENDED_RE.test(value)) {
		return value.slice(4);
	}
	return value;
}

export function isWindowsStylePath(value: string): boolean {
	const cleaned = stripWindowsExtendedPrefix(value);
	return WIN32_DRIVE_RE.test(cleaned) || cleaned.startsWith("\\\\");
}

function normalizeResolvedSlashes(resolved: string, isWin: boolean): string {
	const forward = resolved.replace(/\\/g, "/").normalize("NFC");
	if (isWin && /^[A-Za-z]:\/+$/.test(forward)) {
		return `${forward[0]}:/`;
	}
	if (/^\/+$/.test(forward)) return "/";
	return forward.replace(/\/+$/g, "");
}

export function normalizeSandboxPath(value: string, platform: NodeJS.Platform = process.platform): string {
	const cleaned = stripWindowsExtendedPrefix(value);
	const isWin = platform === "win32" || isWindowsStylePath(cleaned);
	const resolved = isWin ? path.win32.resolve(cleaned) : path.resolve(cleaned);
	return normalizeResolvedSlashes(resolved, isWin);
}

export function isInsideSandboxPath(
	parent: string,
	child: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const isWin = platform === "win32" || isWindowsStylePath(parent) || isWindowsStylePath(child);
	const rootRaw = normalizeSandboxPath(parent, isWin ? "win32" : platform);
	const candidateRaw = normalizeSandboxPath(child, isWin ? "win32" : platform);
	const root = isWin ? rootRaw.toLowerCase() : rootRaw;
	const candidate = isWin ? candidateRaw.toLowerCase() : candidateRaw;
	if (candidate === root) return true;
	const prefix = root.endsWith("/") ? root : `${root}/`;
	return candidate.startsWith(prefix);
}

export function matchesSandboxPath(
	pattern: string,
	candidate: string,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const prefix = pattern.endsWith("/**")
		? pattern.slice(0, -3)
		: pattern.endsWith("/*")
			? pattern.slice(0, -2)
			: pattern;
	return isInsideSandboxPath(prefix, candidate, platform);
}
