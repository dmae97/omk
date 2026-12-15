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
	"fef427d315428a3309c11c9844102179d1c11a4e7add139c2f2030ba40f1444f",
	"5c10448f7f6f192ac6bc60a9225d4477e116b021e129ce841b3f463700d83487",
	"732d80dfdc3529a31692296c6398f5b45c4d85c11a52e9082aa3e03405cb474c",
	"25e61df19aa284ccc8212cdc860c2f05ddca782058f092e48cc5db3ede7fcdb4",
	"81387a984d7678a67534c08b64ed762ca0159fc47fd50d1e59c8a01d1ee42c16",
	"3b96bfb4909dac7efa730a929a6ad746e24931463988e39b6b0a41a4c6471d05",
	"d6c970350b90fff7bcca3453021ba686f2289d5697328ed956941c3b61de4af0",
	"011d859612cb1b4e27ba15214fa299cb81ea3e8d9c1951544daf66c4d5f2066a",
	"2db1335dfd8e867c3e0e0808297ab910badce23c22371552df032b140ba00815",
	"4c7ee791074067b0c0413cc51f896dcc2502d3a90ada0b10db8cf0369cd36339",
	"58b2a04ed4756e4e0bb995a8da9000b762ebdc65832dbc9766e856ac7a997aef",
	"f61c4b05e9759a04d2fb6881984043030f44e519e0f4c0aabeef37b2d0cca7bb",
	"0d073873b95b8217067814393039affbbf62f09042ae515aeca1169a5170bd3f",
	"c69a404f5d87ffca83fd3ec5ff2a802e4443bdeadc4f11c0db839461355a5b71",
	"350abc99364aefd3db228891263d398770fd5b9c338fdc6958d8f5c36be27f2b",
	"d2568c60c359830dd86b40df7fcc712b8119a869a65ee89635f89247c86b2881",
]);

const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_-]*/g;

/** `readContent` returns undefined for files that cannot or should not be scanned. */
export function findOpenCoreLeaks(files, readContent, denied = DENIED_DIGESTS) {
	const seen = new Map();
	const isDenied = (token) => {
		let hit = seen.get(token);
		if (hit === undefined) {
			const lower = token.toLowerCase();
			hit = denied.has(digestIdentifier(token)) || (lower !== token && denied.has(digestIdentifier(lower)));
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
