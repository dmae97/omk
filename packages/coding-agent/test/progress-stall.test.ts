import { describe, expect, it } from "vitest";
import {
	detectProgressStall,
	nearDuplicateSignature,
	normalizeBashCommand,
	normalizeErrorSummary,
	PROGRESS_STALL_WINDOW,
	type StallRecord,
	signatureSimilarity,
	trimStallRecords,
} from "../src/core/progress-stall.ts";
import {
	isProgressStallSteerSuppressed,
	setProgressStallSteerSuppressed,
} from "../src/core/progress-stall-steer-gate.ts";
import { createEnvRemainingBudgetFraction } from "../src/core/remaining-budget-fraction.ts";

function bash(command: string, extra?: Partial<StallRecord>): StallRecord {
	return { toolName: "bash", args: { command }, ...extra };
}

describe("progress-stall normalizer", () => {
	it("masks numbers, quotes, and deep paths", () => {
		expect(normalizeBashCommand(`python3 -c "print(42)"  /a/b/c/d/e.py`)).toContain("STR");
		expect(normalizeBashCommand(`echo 12 34`)).toBe("echo N N");
		expect(nearDuplicateSignature(bash('python3 -c "x=1"'))).toBe(nearDuplicateSignature(bash('python3 -c "x=99"')));
	});

	it("scores near-duplicate regex trial variants highly", () => {
		const a = nearDuplicateSignature(
			bash(`python3 << 'PY'\nimport json, re\npairs=json.load(open("/app/re.json"))\nfen = "a"\nPY`),
		);
		const b = nearDuplicateSignature(
			bash(`python3 << 'PY'\nimport json, re\npairs=json.load(open("/app/re.json"))\nfen = "b-other"\nPY`),
		);
		expect(signatureSimilarity(a, b)).toBeGreaterThanOrEqual(0.65);
	});

	it("normalizes volatile error tokens idempotently and bounds length", () => {
		const a = normalizeErrorSummary(
			"[2026-12-06T21:38:59.123Z] TypeError at /tmp/run-11/app.ts:42:10 (ptr 0x7fff12ab, exit 1)",
		);
		const b = normalizeErrorSummary(
			"[2026-12-07 04:05:06+09:00]  typeerror  at  /tmp/run-99/other.ts:88:3 (ptr 0xDEADBEEF, exit 2)",
		);
		expect(a).toBe(b);
		expect(normalizeErrorSummary(a)).toBe(a);
		expect(normalizeErrorSummary("x".repeat(300))).toHaveLength(200);
	});
});

describe("detectProgressStall", () => {
	it("still blocks exact identical repeats at 6", () => {
		const records = Array.from({ length: 6 }, () => bash("ls"));
		expect(detectProgressStall(records, { warnAfter: 3, stopAfter: 6 })?.kind).toBe("stop");
		expect(detectProgressStall(records.slice(0, 3), { warnAfter: 3, stopAfter: 6 })?.kind).toBe("warn");
	});

	it("does not steer when cat reads distinct Korean filenames", () => {
		const names = "설계 사양 기록 기준 입력 출력 문서 목차 예제 검증 상태 오류 값".split(" ");
		expect(detectProgressStall(names.map((name) => bash(`cat ${name}.md`)))).toBeUndefined();
	});

	it("steers on near-duplicate bash without file progress", () => {
		const records: StallRecord[] = [];
		for (let index = 0; index < 14; index += 1) {
			records.push(bash(`python3 -c "print(${index}); import re, json; json.load(open('/app/re.json'))"`));
		}
		const detection = detectProgressStall(records, {
			windowSize: 32,
			similarityThreshold: 0.65,
			similarNeed: 6,
			noProgressAfter: 12,
		});
		expect(detection?.kind).toBe("steer");
		if (detection?.kind === "steer") {
			expect(detection.similarCount).toBeGreaterThanOrEqual(6);
			expect(detection.noProgressCalls).toBe(12);
		}
	});

	it("treats distinct searches, file slices and history reads as exploration", () => {
		const words = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi".split(" ");
		const investigations = [
			words.map((word) => bash(`rg -n "${word}" packages/coding-agent/src`)),
			words.map((_, i) => bash(`sed -n '${i * 100 + 1},${i * 100 + 100}p' src/core/agent-session.ts`)),
			words.map((_, i) => bash(`cd /app && git show HEAD~${i} -- src/a.ts 2>/dev/null | head -${40 + i}`)),
			words.map((word) => bash(`find . -name "*.ts" | xargs grep -ln "${word}" 2>&1 | sort`)),
			words.map((_, i) => bash(`git -c core.pager=cat log --oneline -n ${i + 1} -- src/a.ts`)),
		];
		for (const records of investigations) expect(detectProgressStall(records)).toBeUndefined();
	});

	it("still steers when similar commands write what they find to files", () => {
		const redirected = Array.from({ length: 14 }, (_, i) => bash(`grep -n "case ${i}" input.txt > out-${i}.txt`));
		const inPlace = Array.from({ length: 14 }, (_, i) => bash(`sed -ni "/case ${i}/p" input.txt`));
		for (const records of [redirected, inPlace]) expect(detectProgressStall(records)?.kind).toBe("steer");
	});

	it("does not steer a distinct productive edit/write sequence", () => {
		const records: StallRecord[] = [];
		for (let index = 0; index < 20; index += 1) {
			if (index % 3 === 0) {
				records.push({
					toolName: "edit",
					args: { path: `f${index}.ts`, oldText: "a", newText: "b" },
					fileMutated: true,
				});
			} else {
				records.push(bash(`python3 -c "print(${index})"`));
			}
		}
		expect(
			detectProgressStall(records, {
				windowSize: 32,
				similarityThreshold: 0.65,
				similarNeed: 6,
				noProgressAfter: 12,
			}),
		).toBeUndefined();
	});

	it("steers when a normalized error recurs 3+ times despite file mutations and an unrelated error", () => {
		const records: StallRecord[] = [
			{ toolName: "edit", args: { path: "a.ts" }, fileMutated: true },
			bash('python3 -c "import re, json; run(1)"', { errorSummary: "Warning: transient timeout 100ms" }),
			{ toolName: "edit", args: { path: "a.ts" }, fileMutated: true },
			bash('python3 -c "import re, json; run(2)"', {
				errorSummary: "[2026-12-06T10:00:01Z] Fail at /tmp/a-1/x.py:12:4 addr 0x10ab code 1",
			}),
			{ toolName: "edit", args: { path: "a.ts" }, fileMutated: true },
			bash('python3 -c "import re, json; run(3)"', {
				errorSummary: "[2026-12-06T10:00:09Z] Fail at /tmp/b-2/y.py:99:8 addr 0x20cd code 2",
			}),
			{ toolName: "edit", args: { path: "a.ts" }, fileMutated: true },
			bash('python3 -c "import re, json; run(4)"', {
				errorSummary: "[2026-12-06T10:00:17Z] Fail at /tmp/c-3/z.py:5:1 addr 0x30ef code 3",
			}),
			bash('python3 -c "import re, json; run(5)"'),
			bash('python3 -c "import re, json; run(6)"'),
			bash('python3 -c "import re, json; run(7)"'),
			bash('python3 -c "import re, json; run(8)"'),
			bash('python3 -c "import re, json; run(9)"'),
		];
		expect(
			detectProgressStall(records, {
				windowSize: 32,
				similarityThreshold: 0.65,
				similarNeed: 6,
				noProgressAfter: 12,
			})?.kind,
		).toBe("steer");
	});

	it("does not steer with file mutations when errors are distinct or repeat fewer than 3 times", () => {
		const records: StallRecord[] = [
			{ toolName: "edit", args: { path: "a.ts" }, fileMutated: true },
			bash('python3 -c "import re, json; run(1)"', { errorSummary: "Error alpha at /tmp/a/x.py:1" }),
			bash('python3 -c "import re, json; run(2)"', { errorSummary: "Error alpha at /tmp/b/y.py:2" }),
			bash('python3 -c "import re, json; run(3)"', { errorSummary: "Error beta at /tmp/c/z.py:3" }),
			bash('python3 -c "import re, json; run(4)"', { errorSummary: "Error gamma at /tmp/d/w.py:4" }),
			bash('python3 -c "import re, json; run(5)"'),
			bash('python3 -c "import re, json; run(6)"'),
			bash('python3 -c "import re, json; run(7)"'),
			bash('python3 -c "import re, json; run(8)"'),
			bash('python3 -c "import re, json; run(9)"'),
			bash('python3 -c "import re, json; run(10)"'),
			bash('python3 -c "import re, json; run(11)"'),
			bash('python3 -c "import re, json; run(12)"'),
		];
		expect(
			detectProgressStall(records, {
				windowSize: 32,
				similarityThreshold: 0.65,
				similarNeed: 6,
				noProgressAfter: 12,
			}),
		).toBeUndefined();
	});

	it("steers when a non-bash tool (edit/MCP) fails 3+ times with the same normalized error", () => {
		const records: StallRecord[] = [
			{
				toolName: "edit",
				args: { path: "a.ts", oldText: "foo 1" },
				errorSummary: "Could not find target text in /tmp/run-1/a.ts:10:2",
			},
			{
				toolName: "edit",
				args: { path: "a.ts", oldText: "foo 2" },
				errorSummary: "Could not find target text in /tmp/run-2/a.ts:22:4",
			},
			{
				toolName: "edit",
				args: { path: "a.ts", oldText: "foo 3" },
				errorSummary: "Could not find target text in /tmp/run-3/a.ts:44:8",
			},
		];
		expect(detectProgressStall(records)).toMatchObject({ kind: "steer", toolName: "edit", similarCount: 3 });

		// A successful mutation resets the non-bash error streak.
		expect(
			detectProgressStall([
				...records.slice(0, 2),
				{ toolName: "edit", args: { path: "a.ts", oldText: "ok" }, fileMutated: true },
				records[2],
			]),
		).toBeUndefined();
	});

	it("does not fire recurring-error stall after an intervening settled success of the same tool", () => {
		const records: StallRecord[] = [
			{ toolName: "read", args: { path: "missing-1.ts" }, errorSummary: "ENOENT: no such file", settled: true },
			{ toolName: "read", args: { path: "missing-2.ts" }, errorSummary: "ENOENT: no such file", settled: true },
			{ toolName: "read", args: { path: "missing-3.ts" }, errorSummary: "ENOENT: no such file", settled: true },
			{ toolName: "read", args: { path: "found.ts" }, settled: true },
			{ toolName: "read", args: { path: "next.ts" }, settled: false },
		];
		expect(detectProgressStall(records)).toBeUndefined();
	});

	it("bounds the ring buffer at W after many pushes", () => {
		const records: StallRecord[] = [];
		for (let index = 0; index < 10_000; index += 1) {
			records.push(bash(`echo ${index}`));
			trimStallRecords(records, PROGRESS_STALL_WINDOW);
		}
		expect(records.length).toBe(PROGRESS_STALL_WINDOW);
	});
});

describe("progress-stall helpers", () => {
	it("toggles the finish-check steer suppression gate", () => {
		setProgressStallSteerSuppressed(false);
		expect(isProgressStallSteerSuppressed()).toBe(false);
		setProgressStallSteerSuppressed(true);
		expect(isProgressStallSteerSuppressed()).toBe(true);
		setProgressStallSteerSuppressed(false);
	});

	it("reports remaining budget from OMK_TIME_BUDGET_SEC", () => {
		let now = 1_000;
		const remaining = createEnvRemainingBudgetFraction({
			env: { OMK_TIME_BUDGET_SEC: "100" },
			now: () => now,
			startedAt: 1_000,
		});
		expect(remaining()).toBeCloseTo(1);
		now = 1_000 + 80_000;
		expect(remaining()).toBeCloseTo(0.2);
		expect(createEnvRemainingBudgetFraction({ env: {} })()).toBeUndefined();
	});
});
