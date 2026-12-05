/**
 * Open-core boundary guard. The AdaptOrch/PESCO policy-synthesis core runs only behind the
 * adaptorch-mcp / adaptorch.com API. Its symbols must never appear in a tracked file here;
 * omk-adaptorch-wpl keeps only the local work-packet loop and its receipts.
 *
 * Usage: node scripts/check-open-core.mjs
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const OPEN_CORE_SYMBOLS = ["pareto_splice", "rs_proposer", "rescue_reselect", "pesco_synthesize_internal"];

/** The guard and its test must name the symbols they look for. */
const SELF = new Set(["scripts/check-open-core.mjs", "scripts/test/check-open-core.test.mjs"]);

const pattern = new RegExp(`\\b(${OPEN_CORE_SYMBOLS.join("|")})\\b`);

/** `readContent` returns undefined for files that cannot or should not be scanned. */
export function findOpenCoreLeaks(files, readContent) {
	const leaks = [];
	for (const path of files) {
		if (SELF.has(path)) continue;
		const content = readContent(path);
		if (content === undefined) continue;
		content.split("\n").forEach((text, index) => {
			const match = pattern.exec(text);
			if (match) leaks.push({ path, line: index + 1, symbol: match[1] });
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
	const listed = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
	if (listed.status !== 0) {
		console.error(`Open-core guard failed: git ls-files exited ${listed.status}: ${listed.stderr}`);
		process.exit(1);
	}
	const leaks = findOpenCoreLeaks(listed.stdout.split("\0").filter(Boolean), readText);
	if (leaks.length > 0) {
		console.error(`Open-core guard failed (${leaks.length}):`);
		for (const { path, line, symbol } of leaks) console.error(`  ${path}:${line} ${symbol}`);
		console.error(
			"Fix: remove the core implementation. Call the remote adaptorch-mcp / adaptorch.com API instead, " +
				"and keep only the local receipt (correctness_claim=false) in omk-adaptorch-wpl.",
		);
		process.exit(1);
	}
	console.log("Open-core guard passed.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
