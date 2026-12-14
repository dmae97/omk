# Fix a blocked Bash sandbox on Ubuntu 24.04

Run these checks in the same terminal, container and user account that run OMK.
A working Linux setup shows `linux backend ready (enforce, … ms probe)` on the
**bash sandbox** line. Credentials and search tools have separate checks.

```sh
omk doctor
command -v bwrap
```

## If bwrap is missing

Install Ubuntu's [bubblewrap package](https://packages.ubuntu.com/noble/bubblewrap)
only if the second command found no executable.

```sh
sudo apt update
sudo apt install bubblewrap
omk doctor
```

## If bwrap is installed but the shell is blocked

Reproduce [OMK's startup probe](../src/core/sandbox/linux-probe.ts) as your
regular user. It runs a shell no-op and should exit silently with status 0.

```sh
bwrap --die-with-parent --new-session --unshare-all \
  --ro-bind / / --proc /proc --dev /dev -- /bin/sh -c ':'
printf 'probe exit %s\n' "$?"
```

Keep the error message and check for a denial at the same time.

```sh
sysctl kernel.apparmor_restrict_unprivileged_userns user.max_user_namespaces
journalctl -k -b --since '5 minutes ago' --grep='apparmor="DENIED"'
```

If you lack access to kernel logs, ask your administrator to run the journal
query on the host. A container may have no access to the host journal.

| Observation | Next step |
| --- | --- |
| Probe passes but OMK still reports a block | Check `type -a bwrap` and the PATH of the OMK process. Restart OMK in the shell where the probe passed. |
| The log names `bwrap` or its profile and denies a namespace operation or capability at the probe time | Ask the administrator to check `sudo aa-status` and review a scoped profile for the installed executable. Use an approved host with working namespaces while that review is pending. |
| `user.max_user_namespaces` is zero, or the error mentions a namespace limit | Ask the host administrator to check the namespace limit and current usage. A nonzero limit can still be exhausted. |
| The probe fails only in a container | Ask the runner owner to check the container's namespace and seccomp policy. Use a runner that permits the probe. |
| Only `Operation not permitted` or a restriction value of `1` is visible | The cause is unresolved. Save the probe error, `bwrap --version` and the sandbox line from `omk doctor` for the host administrator. |

[Ubuntu 24.04 restricts capabilities inside unprivileged user namespaces](https://documentation.ubuntu.com/release-notes/24.04/#unprivileged-user-namespace-restrictions).
The setting alone cannot identify which policy blocked this run. A profile
granting permissions to a general-purpose launcher can affect every caller of
that launcher. Keep AppArmor enabled and run OMK without elevated privileges.

## Verify recovery

Restart OMK after a policy or package change. Run `omk doctor` again and
confirm the sandbox line shows **enforce** and **backend ready**. Inside OMK,
run `!pwd` to check an actual local shell command. For the machine-readable
report, run `omk doctor --json` and inspect the check with `id` equal to
`sandbox`. Verify the mode even if the overall exit code is zero.

[Other platforms and sandbox modes](sandbox-setup.md) · [Try a locked check](goal-demo.md)
