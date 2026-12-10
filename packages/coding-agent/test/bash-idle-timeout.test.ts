import { describe, expect, it } from "vitest";
import { createLocalBashOperations } from "../src/core/tools/bash-local-operations.ts";

const run = (command: string, idleTimeoutMs = 500) =>
	createLocalBashOperations({ idleTimeoutMs }).exec(command, process.cwd(), { onData: () => {} });

describe("local bash idle timeout (output + CPU activity)", () => {
	it("kills a silent, idle command after idleTimeoutMs", async () => {
		const started = Date.now();
		await expect(run("sleep 10")).rejects.toThrow(/^idle-timeout:/);
		expect(Date.now() - started).toBeLessThan(4_000);
	});

	it("keeps a command alive while it keeps printing", async () => {
		const result = await run("for i in 1 2 3 4 5 6; do echo tick; sleep 0.2; done");
		expect(result.exitCode).toBe(0);
	});

	it.skipIf(process.platform !== "linux")("keeps a silent but CPU-busy command alive", async () => {
		const busy = `"${process.execPath}" -e "const e=Date.now()+1500;while(Date.now()<e){}"`;
		const result = await run(busy);
		expect(result.exitCode).toBe(0);
	});

	it("leaves behavior unchanged when idleTimeoutMs is not set", async () => {
		const result = await createLocalBashOperations().exec("sleep 0.7", process.cwd(), { onData: () => {} });
		expect(result.exitCode).toBe(0);
	});
});
