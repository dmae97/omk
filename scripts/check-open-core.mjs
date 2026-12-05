/**
 * Open-core boundary guard. The AdaptOrch/PESCO policy-synthesis core runs only behind the
 * adaptorch-mcp / adaptorch.com API. No tracked file may use one of its identifiers.
 * This public file holds only digests, so the guard does not publish the names it protects.
 *
 * Usage:
 *   node scripts/check-open-core.mjs                  # scan tracked files
 *   node scripts/check-open-core.mjs --digest < names # print a digest per stdin line
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// shortcut: plain SHA-256 hides names from readers, not from someone guessing candidates; move to a CI-held HMAC key if that matters.
export function digestIdentifier(name) {
	return createHash("sha256").update(`omk-open-core/v1:${name}`).digest("hex");
}

export const DENIED_DIGESTS = new Set([
	"a177f50f6735cc908084fcdf1ef3d0bae090c32eb2d15401cea48d398643136e",
	"b008156b65c92f3b735c878280903726eb3378c3b19676e0d547b4a02c16fd08",
	"9a4b6c281d5f72ca74ef5e1542d42e8f993ad1e9828397b544308e4a3d371398",
	"f033bc4eb2c1f36bb80f79d60984117d25864ce6667c06d6790387612b7e29fd",
]);

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g;

/** `readContent` returns undefined for files that cannot or should not be scanned. */
export function findOpenCoreLeaks(files, readContent, denied = DENIED_DIGESTS) {
	const seen = new Map();
	const isDenied = (token) => {
		let hit = seen.get(token);
		if (hit === undefined) {
			hit = denied.has(digestIdentifier(token));
			seen.set(token, hit);
		}
		return hit;
	};
	const leaks = [];
	for (const path of files) {
		const content = readContent(path);
		if (content === undefined) continue;
		content.split("\n").forEach((text, index) => {
			if ((text.match(IDENTIFIER) ?? []).some(isDenied)) leaks.push({ path, line: index + 1 });
		});
	}
	return leaks;
}

function readText(path) {
	try {
		const buffer = readFileSync(join(repoRoot, path));
		return buffer.includes(0) ? undefined : buffer.toString("utf8");
	} catch {
		return undefined;
	}
}

function main() {
	if (process.argv[2] === "--digest") {
		for (const name of readFileSync(0, "utf8").split("\n")) {
			if (name.trim()) console.log(digestIdentifier(name.trim()));
		}
		return;
	}
	const listed = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
	if (listed.status !== 0) {
		console.error(`Open-core guard failed: git ls-files exited ${listed.status}: ${listed.stderr}`);
		process.exit(1);
	}
	const leaks = findOpenCoreLeaks(listed.stdout.split("\0").filter(Boolean), readText);
	if (leaks.length > 0) {
		// The matched identifier is not printed: CI logs of this public repository are public.
		console.error(`Open-core guard failed (${leaks.length}):`);
		for (const { path, line } of leaks) console.error(`  ${path}:${line}`);
		console.error(
			"Fix: remove the server-only core identifier. Call the remote adaptorch-mcp / adaptorch.com API instead, " +
				"and keep only the local receipt (correctness_claim=false) in omk-adaptorch-wpl.",
		);
		process.exit(1);
	}
	console.log("Open-core guard passed.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
