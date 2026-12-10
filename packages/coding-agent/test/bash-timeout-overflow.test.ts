import { describe, expect, it } from "vitest";
import { createLocalBashOperations } from "../src/core/tools/bash-local-operations.ts";

// Node fires a timer longer than 2^31-1 ms after 1 ms; a huge timeout must mean "effectively unbounded".
describe("local bash timeout above the Node timer limit", () => {
	for (const timeout of [3_000_000, Number.POSITIVE_INFINITY]) {
		it(`does not kill the command early for timeout=${timeout}s`, async () => {
			const result = await createLocalBashOperations().exec("sleep 0.2; echo ok", process.cwd(), {
				onData: () => {},
				timeout,
			});
			expect(result.exitCode).toBe(0);
		});
	}
});
