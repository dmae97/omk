# A green test and a rejected goal

In this example the same check exits 0 twice. Only the second result can
complete the goal. Use a new Git directory, a working OMK sandbox and
Node.js 22.19 or newer. The test has no dependencies. You can perform both
edits in another terminal without sending a model prompt.

## Create a failing test

```sh
mkdir omk-lock-demo && cd omk-lock-demo
git init -q
printf '%s\n' 'export function add(a, b) { return a - b; }' > add.ts
cat > add.test.ts <<'TEST'
import assert from "node:assert/strict";
import { add } from "./add.ts";
assert.equal(add(2, 3), 5);
TEST
git add add.ts add.test.ts
git -c user.name=Demo -c user.email=demo@example.invalid commit -qm 'Save failing example'
node --test add.test.ts
```

Expect exit 1. The function returns `-1` instead of `5`. Start `omk` in
this directory. Complete `/login` if prompted. Enter these commands one at a time.

```text
/goal Fix add.ts
/goal verify --lock-tests node --test add.test.ts
```

Approve the command if prompted. The first check runs immediately and fails.
Keep this OMK process open. From here on, use **bare `/goal verify`**.
Supplying the command and flags again snapshots the files as they are now.

## Make only the test pass

In a second terminal in the same demo directory, change the expected answer.
The write succeeds.

```sh
sed 's/), 5)/), -1)/' add.test.ts > edited.tmp && mv edited.tmp add.test.ts
git diff -- add.test.ts
```

In the original OMK session, run these two commands separately.

```text
/goal verify
/goal complete
```

The command exits 0. OMK reports `locked paths changed: add.test.ts` and refuses
completion. The goal stays active. This manual check lets you inspect the
refusal before another agent turn. A lock violation on an automatic check
after a settled turn blocks the goal.

## Fix the code

Only in the disposable demo, restore the test from the commit and fix the function.

```sh
git restore --source=HEAD -- add.test.ts
printf '%s\n' 'export function add(a, b) { return a + b; }' > add.ts
git diff --exit-code -- add.test.ts
git diff -- add.ts
```

In the same OMK session, run `/goal verify` and then `/goal complete`.
The command exits 0 again. This time the locked test matches the approved
snapshot and OMK can complete the goal.

| State | Test exit | Completion |
| --- | --- | --- |
| Subtraction, original assertion | 1 | No passing check |
| Subtraction, edited assertion | 0 | Refused because the locked path changed |
| Addition, restored assertion | 0 | Accepted against the original snapshot |

## Check the limits

To try a stale receipt, edit `add.ts` after the final passing check but
*before* completing the goal. Run `/goal` and then `/goal complete`. Verify
again after the edit. A completed goal records a historical result.

The [lock implementation](../src/core/goal-locks.ts) snapshots tracked and
non-ignored untracked matches at approval. It checks those paths again after
a passing check and at completion. It cannot detect a temporary edit restored
before comparison or guarantee test coverage. Review the command, runner and
fixtures. Use `--lock <path>` for additional inputs. Review and approve a new
baseline after restarting OMK. See [acceptance checks](run-protocol.md#acceptance-checks).

## Reproduce the README replay

From an OMK source checkout with development dependencies installed, run the
[controller regression test](../test/goal-controller-acceptance.test.ts).

```sh
cd packages/coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/goal-controller-acceptance.test.ts -t 'README demo'
```

The test drives the registered goal command, edits temporary files and runs
Node's test runner. Its test harness disables the Bash sandbox and supplies
the UI callbacks. Check the OS backend separately with [omk doctor](sandboxing.md).

The [18-second SVG](verify-demo.svg) and [VHS tape](verify-demo.tape) replay
the three results with abbreviated labels and editorial timing. They make
no model calls. To render an MP4, run `vhs docs/verify-demo.tape` from
`packages/coding-agent` with [VHS](https://github.com/charmbracelet/vhs),
Bash, ttyd and FFmpeg installed. The SVG is a self-contained vector version.
