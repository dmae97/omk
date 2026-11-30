import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

test("independent google request oracle stays fresh and immutable", () => {
	const path = "native/omk-providers/tests/fixtures/google.json";
	const before = readFileSync(path, "utf8");
	const run = spawnSync(process.execPath, ["scripts/record-google-fixtures.mjs", "--check"], {
		encoding: "utf8",
		timeout: 45000,
		maxBuffer: 1024 * 1024,
	});
	assert.equal(run.error, undefined);
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /25 independent Node google requests/);
	assert.equal(readFileSync(path, "utf8"), before);
	const data = JSON.parse(before);
	assert.equal(data.schema, "omk.google-request.v1");
	const request = (id) => data.cases.find((c) => c.id === id).request;
	const body = (id) => JSON.parse(request(id).body);
	assert.equal(
		request("basic").url,
		"https://synthetic.invalid/v1beta/models/synthetic-gemini:streamGenerateContent?alt=sse",
	);
	assert.equal(body("empty-system").systemInstruction, undefined);
	assert.equal(body("choice-without-tools").toolConfig, undefined);
	assert.deepEqual(body("thinking-off-flash").generationConfig.thinkingConfig, { thinkingLevel: "MINIMAL" });
	assert.deepEqual(
		body("history").contents.map((c) => c.role),
		["user", "model", "user", "model", "user"],
	);
});
