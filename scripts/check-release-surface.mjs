#!/usr/bin/env node

// Release-surface guard: the published npm tarballs and binary staging must never
// contain .omk project/local state, paths escaping the package root, nested
// node_modules inside shipped examples, or leaked private PESCO / proprietary RSI
// paths or content. They must also contain their license and selected notices for
// third-party material shipped by these packages.
//
// Usage: node scripts/check-release-surface.mjs

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = [
	"packages/ai",
	"packages/tui",
	"packages/agent",
	"packages/protocol",
	"packages/adaptorch-wpl",
	"packages/coding-agent",
	"packages/book-to-skill",
	"packages/speak-like-you-eat",
];

// book-to-skill has its own upstream-derived LICENSE, so it must not be
// replaced with the root license. The other packages ship the root license.
const rootLicensePackages = new Set(packages.filter((pkg) => pkg !== "packages/book-to-skill"));
const additionalNotices = new Map([
	["packages/ai", ["DEVIN-NOTICE"]],
	["packages/coding-agent", ["resources/pstack/LICENSE"]],
	["packages/book-to-skill", ["vendor/book-to-skill/LICENSE.md"]],
	["packages/speak-like-you-eat", ["UPSTREAM-LICENSE"]],
]);

export const FORBIDDEN_RELEASE_PATHS = [
	{
		name: ".omk project/local state",
		test: (path) => /(^|\/)\.omk(\/|$)/.test(path),
	},
	{
		name: "path escaping package root",
		test: (path) => path.startsWith(".."),
	},
	{
		name: "nested node_modules in shipped examples",
		test: (path) => /^examples\/.*node_modules\//.test(path),
	},
	{
		name: "private PESCO artifact path",
		test: (path) => /(^|\/|[._-])pesco([._/-]|$)/i.test(path),
	},
	{
		name: "private RSI artifact path",
		test: (path) => /(^|\/|[._-])(private[-_]?rsi|rsi[-_](?:engine|core|policy|promotion|formula|secret|eval|bias))/i.test(path),
	},
];

export const FORBIDDEN_RELEASE_CONTENT = [
	{
		name: "private PESCO reference",
		pattern: /\bpesco\b|pesco[.]initial-routing|OMK[_]PESCO[_]/i,
	},
	{
		name: "private RSI reference",
		pattern: /\bprivate[-_]?rsi\b|\brsi[-_](?:engine|core|policy|promotion|formula|secret|eval|bias)\b|\brecursive[- ]self[- ]improv/i,
	},
	{
		name: "owner private agent-home path",
		pattern: /\/(?:home|Users)\/(?!user\/|u\/|you\/|example\/)[^/\s"'<>$]+\/\.omk\/agent/i,
	},
];

export function findForbiddenPackedPaths(filePaths, rules = FORBIDDEN_RELEASE_PATHS) {
	const hits = [];
	for (const filePath of filePaths) {
		for (const rule of rules) {
			if (rule.test(filePath)) hits.push({ path: filePath, rule: rule.name });
		}
	}
	return hits;
}

export function findForbiddenReleaseContent(filePaths, readText, rules = FORBIDDEN_RELEASE_CONTENT) {
	const hits = [];
	for (const filePath of filePaths) {
		const content = readText(filePath);
		if (content === undefined) continue;
		for (const rule of rules) {
			if (rule.pattern.test(content)) hits.push({ path: filePath, rule: rule.name });
		}
	}
	return hits;
}

function readUtf8IfText(fullPath) {
	let raw;
	try {
		raw = readFileSync(fullPath);
	} catch {
		return undefined;
	}
	if (raw.includes(0)) return undefined;
	return raw.toString("utf8");
}

function main() {
	const rootLicense = readFileSync(join(repoRoot, "LICENSE"));
	const failures = [];

	for (const pkg of packages) {
		const result = spawnSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
			cwd: join(repoRoot, pkg),
			encoding: "utf8",
			stdio: ["inherit", "pipe", "pipe"],
		});
		if (result.status !== 0) {
			failures.push(`${pkg}: npm pack --dry-run failed\n${result.stderr}`);
			continue;
		}
		// npm lifecycle output (prepare/postinstall logs) can precede the JSON payload
		// on some npm versions; slice from the first JSON array token.
		const jsonStart = result.stdout.indexOf("[{");
		const packed = JSON.parse(jsonStart > 0 ? result.stdout.slice(jsonStart) : result.stdout)[0];
		const packedPathList = packed.files.map((file) => file.path);
		const packedPaths = new Set(packedPathList);
		for (const required of ["LICENSE", ...(additionalNotices.get(pkg) ?? [])]) {
			if (!packedPaths.has(required)) failures.push(`${pkg}: missing license or notice: ${required}`);
		}
		if (rootLicensePackages.has(pkg) && packedPaths.has("LICENSE")) {
			const packageLicense = readFileSync(join(repoRoot, pkg, "LICENSE"));
			if (!packageLicense.equals(rootLicense)) failures.push(`${pkg}: LICENSE differs from the root LICENSE`);
		}
		for (const hit of findForbiddenPackedPaths(packedPathList)) {
			failures.push(`${pkg}: ${hit.rule}: ${hit.path}`);
		}
		for (const hit of findForbiddenReleaseContent(packedPathList, (relPath) =>
			readUtf8IfText(join(repoRoot, pkg, relPath)),
		)) {
			failures.push(`${pkg}: ${hit.rule} in shipped content: ${hit.path}`);
		}
		console.log(`${pkg}: ${packed.files.length} files checked`);
	}

	if (failures.length > 0) {
		console.error("\nRelease-surface check failed:");
		for (const failure of failures) console.error(`  ${failure}`);
		process.exit(1);
	}
	console.log("Release surface OK: required license paths and selected notices found; no forbidden paths or private leakage.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
