import { describe, expect, it } from "vitest";
import { subagentWorkerEnv } from "../examples/extensions/subagent/worker-env.ts";
import type { LoadedExtensionInfo } from "../src/core/extensions/internal-loaded-extensions.ts";
import { workerSessionEnv } from "../src/core/subagents/worker-env.ts";
import { selectWorkerExtensions } from "../src/core/subagents/worker-extensions.ts";

function loaded(name: string, extra: Partial<LoadedExtensionInfo> = {}): LoadedExtensionInfo {
	const path = extra.path ?? `/ext/${name}.ts`;
	return {
		name,
		path,
		resolvedPath: path,
		source: "auto",
		scope: "user",
		origin: "top-level",
		providers: [],
		hooks: [],
		...extra,
	};
}

describe("OMK_WORKER_EXTENSIONS for native workers", () => {
	const memory = loaded("memory");
	const proxy = loaded("proxy", { providers: ["my-proxy"] });

	it("loads nothing but the extension behind the worker's model provider by default", () => {
		expect(selectWorkerExtensions([memory, proxy], undefined, "anthropic")).toEqual({ paths: [], notes: [] });
		expect(selectWorkerExtensions([memory, proxy], " ", "my-proxy").paths).toEqual([proxy.resolvedPath]);
	});

	it("loads every extension of the lead for `all`, and the named ones for a list", () => {
		expect(selectWorkerExtensions([memory, proxy], "ALL", undefined).paths).toEqual([
			memory.resolvedPath,
			proxy.resolvedPath,
		]);
		expect(selectWorkerExtensions([memory, proxy], "memory, /ext/proxy.ts", undefined)).toEqual({
			paths: [memory.resolvedPath, proxy.resolvedPath],
			notes: [],
		});
	});

	it("names an entry that matches no extension, or two", () => {
		const twin = loaded("memory", { path: "/other/memory/index.ts" });
		const { paths, notes } = selectWorkerExtensions([memory, twin], "memory,typo", undefined);
		expect(paths).toEqual([]);
		expect(notes).toEqual([
			"OMK_WORKER_EXTENSIONS: 2 loaded extensions are called memory, so subagents load none of them; use the path",
			"OMK_WORKER_EXTENSIONS: no loaded extension matches typo",
		]);
	});

	it("names an extension that changes provider requests and stays out", () => {
		const signer = loaded("signer", { hooks: ["before_provider_request"] });
		expect(selectWorkerExtensions([signer], undefined, undefined).notes).toEqual([
			"signer changes provider requests but is not loaded in subagents; set OMK_WORKER_EXTENSIONS=signer to load it",
		]);
		expect(selectWorkerExtensions([signer], "signer", undefined).notes).toEqual([]);
	});
});

describe("the environment of a native worker", () => {
	it("holds the values a worker process is started with", () => {
		const lead = {
			PATH: "/bin",
			OMK_TIME_BUDGET_SEC: "600",
			OMK_FINISH_CHECK: "always",
			OMK_FINISH_CHECK_REVERIFY: "1",
			OMK_SKILL_AUTO_LOAD: "1",
			OMK_SKILL_SEARCH: "1",
			OMK_ADAPTIVE_EFFORT: "1",
			OMK_TODO_VERIFY: "1",
			OMK_RUN_LOG_DIR: "/logs",
		};
		for (const env of [lead, { ...lead, OMK_FINISH_CHECK_WORKERS: "1" }]) {
			// The deliverable guard has no worker form at all, so a native worker needs no switch for it.
			const { OMK_DELIVERABLE_GUARD, ...process } = subagentWorkerEnv(env);
			expect(OMK_DELIVERABLE_GUARD).toBe("0");
			expect(workerSessionEnv(env)).toEqual(process);
		}
	});
});
