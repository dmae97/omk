# Bash sandbox setup

By default OMK runs built-in local Bash commands inside an OS sandbox.
If the sandbox cannot start, OMK blocks the command. Run `omk doctor` to
check the backend and active mode.

```bash
omk doctor
#   ✓ bash sandbox   linux backend ready (enforce, 10 ms probe)
```

On Linux OMK checks the backend by starting `bwrap` with the same
namespace flags it uses for real commands. A binary on `PATH` that cannot create namespaces is
reported as unavailable instead of failing later on your first `!ls`.

## Linux

Install bubblewrap from your distribution:

| Distribution | Command |
| --- | --- |
| Debian, Ubuntu | `sudo apt install bubblewrap` |
| Fedora, RHEL | `sudo dnf install bubblewrap` |
| Arch | `sudo pacman -S bubblewrap` |
| openSUSE | `sudo zypper install bubblewrap` |
| Alpine | `sudo apk add bubblewrap` |

Restart OMK afterwards; the sandbox is detected once per session.

### Ubuntu and restricted runners

If `bwrap` is installed but the probe fails, follow the
[Ubuntu 24.04 and container troubleshooting guide](sandboxing.md).
It reproduces the probe and distinguishes AppArmor denials from namespace
limits and container policy. Keep enforcement enabled while diagnosing the failure.

## macOS

`sandbox-exec` is part of macOS; nothing to install.

## Windows

Native Windows has no supported sandbox backend, so bash is blocked under the default `enforce`
mode. Run OMK inside WSL2, where the Linux instructions above apply.

## Running without isolation

`OMK_BASH_SANDBOX=audit` runs commands unwrapped and still records every spawn decision in the
session's replay ledger. `OMK_BASH_SANDBOX=off` disables the sandbox policy entirely. Both are
explicit choices: OMK never falls back to them on its own.
