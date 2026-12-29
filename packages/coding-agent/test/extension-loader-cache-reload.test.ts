import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadExtensions } from "../src/core/extensions/loader.ts";

describe("extension loader shared jiti cache and reload eviction", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omk-ext-cache-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("evaluates a shared local helper once per batch and reloads edited files on the next batch", async () => {
		const helperPath = path.join(tempDir, "helper.ts");
		const extAPath = path.join(tempDir, "ext-a.ts");
		const extBPath = path.join(tempDir, "ext-b.ts");
		const counterKey = "__omkSharedHelperEvalCount__";
		const g = globalThis as Record<string, unknown>;
		delete g[counterKey];

		fs.writeFileSync(
			helperPath,
			`const g = globalThis as Record<string, number>;\n` +
				`g.${counterKey} = (g.${counterKey} ?? 0) + 1;\n` +
				`export const VALUE = "v1";\n`,
		);
		fs.writeFileSync(
			extAPath,
			`import { VALUE } from "./helper.ts";\n` +
				`export default function (api) { api.registerCommand("ext-a", { description: VALUE, handler: async () => {} }); }\n`,
		);
		fs.writeFileSync(
			extBPath,
			`import { VALUE } from "./helper.ts";\n` +
				`export default function (api) { api.registerCommand("ext-b", { description: VALUE, handler: async () => {} }); }\n`,
		);

		const first = await loadExtensions([extAPath, extBPath], tempDir);
		expect(first.errors).toEqual([]);
		expect(first.extensions).toHaveLength(2);
		expect(first.extensions[0].commands.get("ext-a")?.description).toBe("v1");
		expect(first.extensions[1].commands.get("ext-b")?.description).toBe("v1");
		expect(g[counterKey]).toBe(1);

		fs.writeFileSync(
			helperPath,
			`const g = globalThis as Record<string, number>;\n` +
				`g.${counterKey} = (g.${counterKey} ?? 0) + 1;\n` +
				`export const VALUE = "v2";\n`,
		);
		fs.writeFileSync(
			extAPath,
			`import { VALUE } from "./helper.ts";\n` +
				`export default function (api) { api.registerCommand("ext-a-v2", { description: VALUE, handler: async () => {} }); }\n`,
		);

		const second = await loadExtensions([extAPath, extBPath], tempDir);
		expect(second.errors).toEqual([]);
		expect(second.extensions).toHaveLength(2);
		expect(second.extensions[0].commands.get("ext-a-v2")?.description).toBe("v2");
		expect(second.extensions[1].commands.get("ext-b")?.description).toBe("v2");
		expect(g[counterKey]).toBe(2);

		delete g[counterKey];
	});
});
