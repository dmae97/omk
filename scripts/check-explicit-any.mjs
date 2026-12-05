#!/usr/bin/env node
/**
 * Explicit `any` ratchet.
 *
 * AGENTS.md says "Avoid `any`", but biome's `noExplicitAny` is off, so the rule was prose an agent
 * could skip, and every existing `any` is a pattern the next agent copies. Existing uses are frozen
 * per file in `scripts/explicit-any-baseline.json`: the gate fails when a file gains an explicit
 * `any`, and reports files that dropped below their record so the baseline can be tightened.
 *
 * Counting uses the TypeScript parser (a root devDependency), so `any` in comments, strings,
 * `Promise.any()` or a variable name never counts, and `Record<string, any>` or `T = any` always does.
 *
 * Usage:
 *   node scripts/check-explicit-any.mjs            # verify
 *   node scripts/check-explicit-any.mjs --update   # rewrite the baseline (shrink only)
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(repoRoot, "scripts", "explicit-any-baseline.json");

export function countExplicitAny(source) {
	const file = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
	let count = 0;
	const visit = (node) => {
		if (node.kind === ts.SyntaxKind.AnyKeyword) count += 1;
		ts.forEachChild(node, visit);
	};
	visit(file);
	return count;
}

function* sourceFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) yield* sourceFiles(path);
		else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && !entry.name.endsWith(".test.ts")) yield path;
	}
}

export function scan(root = repoRoot) {
	const counts = {};
	const packages = join(root, "packages");
	for (const pkg of readdirSync(packages, { withFileTypes: true })) {
		const src = join(packages, pkg.name, "src");
		if (!pkg.isDirectory() || !existsSync(src)) continue;
		for (const file of sourceFiles(src)) {
			const count = countExplicitAny(readFileSync(file, "utf8"));
			if (count > 0) counts[relative(root, file).split("\\").join("/")] = count;
		}
	}
	return counts;
}

export function compareToBaseline(current, baseline) {
	const grown = [];
	const shrank = [];
	for (const [file, count] of Object.entries(current)) {
		const allowed = baseline[file] ?? 0;
		if (count > allowed) grown.push(`${file}: ${count} explicit any, baseline ${allowed}`);
		else if (count < allowed) shrank.push(file);
	}
	for (const file of Object.keys(baseline)) if (!(file in current)) shrank.push(file);
	return { grown, shrank };
}

function main() {
	const current = scan();
	const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
	const { grown, shrank } = compareToBaseline(current, baseline);
	if (process.argv.includes("--update")) {
		// The first --update records the starting point; later ones may only shrink it.
		if (grown.length > 0 && existsSync(baselinePath)) {
			console.error(`Refusing to grow the explicit-any baseline:\n  ${grown.join("\n  ")}`);
			process.exit(1);
		}
		const sorted = Object.fromEntries(Object.entries(current).sort(([a], [b]) => a.localeCompare(b)));
		writeFileSync(baselinePath, `${JSON.stringify(sorted, null, "\t")}\n`);
		console.log(`Explicit-any baseline written: ${Object.keys(sorted).length} file(s).`);
		return;
	}
	if (grown.length > 0) {
		console.error(
			"New explicit `any`. It switches off type checking, and the next agent copies it.\n" +
				"Fix the type instead: take `unknown` and narrow it, parse external data at the boundary\n" +
				"into a named type, or add a type parameter. Do not move the `any` to another file.\n  " +
				grown.join("\n  "),
		);
		process.exit(1);
	}
	const total = Object.values(current).reduce((sum, count) => sum + count, 0);
	const note = shrank.length > 0 ? ` ${shrank.length} file(s) shrank; run with --update to tighten the baseline.` : "";
	console.log(`Explicit any OK: ${total} held at baseline.${note}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
