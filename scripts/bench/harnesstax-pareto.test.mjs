import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { computeParetoFrontier, exportHarnessTaxJsonl, renderParetoSvg } from "./harnesstax-pareto.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, "fixtures", "pareto-4way-synthetic.json");

test("computeParetoFrontier keeps only non-dominated cost/pass points", () => {
	const frontier = computeParetoFrontier([
		{ harness: "a", costPerSolvedTaskUsd: 1.2, passAt1: 50 },
		{ harness: "b", costPerSolvedTaskUsd: 0.4, passAt1: 75 },
		{ harness: "c", costPerSolvedTaskUsd: 0.9, passAt1: 60 },
	]);
	assert.deepEqual(
		frontier.map((p) => p.harness),
		["b"],
	);
});

test("exportHarnessTaxJsonl emits valid harnesstax.trajectory.v1 JSONL records", () => {
	const manifest = JSON.parse(readFileSync(fixturePath, "utf8"));
	const jsonl = exportHarnessTaxJsonl(manifest);
	const rows = jsonl.trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(rows.length, 16);
	assert.equal(rows[0].schema, "harnesstax.trajectory.v1");
	assert.equal(rows[0].synthetic_fixture, true);
});

test("renderParetoSvg generates a white-and-navy SVG with synthetic fixture disclaimer", () => {
	const manifest = JSON.parse(readFileSync(fixturePath, "utf8"));
	const svg = renderParetoSvg(manifest);
	assert.match(svg, /^<\?xml version="1\.0"/);
	assert.match(svg, /#0F294A/);
	assert.match(svg, /SYNTHETIC FIXTURE/);
	assert.match(svg, /omk-pareto/);
});
