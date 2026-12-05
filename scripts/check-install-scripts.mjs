#!/usr/bin/env node
/**
 * Install-script gate for the shipped dependency closure.
 *
 * Users are told to install with --ignore-scripts today. The goal is that a plain
 * `npm install -g open-multi-agent-kit` runs no lifecycle script that matters, so
 * every package in the closure of the published workspace packages that declares
 * preinstall/install/postinstall must be on the allowlist below with a reason.
 * Example and private workspaces are not shipped and are skipped.
 *
 * shortcut: reads package-lock.json, not the registry tarballs; the release smoke
 * (`npm install --foreground-scripts` on a clean runner) is the upgrade.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Package name -> why its install script is acceptable in the shipped closure. */
export const INSTALL_SCRIPT_ALLOWLIST = {
	"@google/genai": "preinstall is `echo 'preinstall: no-op'`; skipping it changes nothing",
	protobufjs: "postinstall only prints a version-mismatch warning; the library works without it",
};

const DEP_KINDS = ["dependencies", "optionalDependencies", "peerDependencies"];

function resolveInstalled(lock, fromPath, name) {
	// npm lookup: nearest node_modules walking up from the requiring package, then the root.
	let base = fromPath;
	for (;;) {
		const candidate = base === "" ? `node_modules/${name}` : `${base}/node_modules/${name}`;
		if (lock.packages[candidate]) return candidate;
		if (base === "") return undefined;
		const cut = base.lastIndexOf("/node_modules/");
		base = cut === -1 ? "" : base.slice(0, cut);
	}
}

export function shippedInstallScripts(lock) {
	const roots = Object.entries(lock.packages)
		.filter(([path, pkg]) => path.startsWith("packages/") && !path.includes("/examples/") && !path.includes("node_modules/") && pkg.private !== true)
		.map(([path]) => path);
	const seen = new Set();
	const queue = [...roots];
	const found = new Map();
	while (queue.length > 0) {
		const path = queue.pop();
		if (seen.has(path)) continue;
		seen.add(path);
		let pkg = lock.packages[path];
		if (pkg?.link) {
			queue.push(pkg.resolved);
			continue;
		}
		if (!pkg) continue;
		if (pkg.hasInstallScript && !roots.includes(path)) {
			const name = pkg.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
			found.set(name, path);
		}
		for (const kind of DEP_KINDS) {
			for (const name of Object.keys(pkg[kind] ?? {})) {
				const target = resolveInstalled(lock, path, name);
				if (target !== undefined) queue.push(target);
			}
		}
	}
	return { roots, found };
}

export function checkInstallScripts(lock, allowlist = INSTALL_SCRIPT_ALLOWLIST) {
	const { roots, found } = shippedInstallScripts(lock);
	const errors = [];
	for (const path of roots) {
		const scripts = lock.packages[path].scripts ?? {};
		for (const hook of ["preinstall", "install", "postinstall"]) if (scripts[hook]) errors.push(`${path} declares ${hook}`);
	}
	for (const [name, path] of found) if (!(name in allowlist)) errors.push(`${name} (${path}) runs an install script and is not allowlisted`);
	for (const name of Object.keys(allowlist)) if (!found.has(name)) errors.push(`${name} is allowlisted but no longer runs an install script; remove it`);
	return errors;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const root = new URL("..", import.meta.url).pathname;
	const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
	for (const path of Object.keys(lock.packages)) {
		if (!path.startsWith("packages/") || path.includes("node_modules/")) continue;
		lock.packages[path].scripts = JSON.parse(readFileSync(join(root, path, "package.json"), "utf8")).scripts;
	}
	const errors = checkInstallScripts(lock);
	if (errors.length > 0) {
		console.error(`Install-script gate failed (${errors.length}):\n${errors.map((e) => `  ${e}`).join("\n")}`);
		process.exit(1);
	}
	console.log(`Install scripts OK: ${Object.keys(INSTALL_SCRIPT_ALLOWLIST).length} allowlisted in the shipped closure.`);
}
