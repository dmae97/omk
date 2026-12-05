# Security Policy

This document should guide you about understanding the security concept behind
OMK and also where the boundaries are.

In general OMK is a coding agent that runs locally within the security boundary
of the user that is running it.  By default, built-in local bash runs under an
OS sandbox (`sandbox-exec` on macOS, `bwrap` on Linux) with writes limited to
the workspace and temporary directory and no network, and it fails closed when
no backend is available.  The sandbox covers only that bash tool.  The other
file tools, extensions, skills, MCP servers and the OMK process itself run with
the user's permissions.  It is the responsibility of the user to monitor those
operations or to contain OMK within a container, virtual machine or other
sandbox solution.

OMK treats the local user account and files writable by that account as inside
the same trust boundary as the OMK process itself.  If an attacker can modify files
under the user's home directory, workspace, shell startup files, environment, or
OMK configuration, they can generally influence OMK or other local developer tools.
Reports that depend on such prior local write access are not security
vulnerabilities unless they demonstrate how OMK grants that write access or crosses
an operating-system privilege boundary.

OMK relies on users installing trustworthy extensions and loading trustworthy
skills and only using OMK within trusted repositories.  This is because files
like `AGENTS.md` or instructions in comments can be used to prompt inject the
coding agent trivially and this cannot be protected against.

## Reporting a Vulnerability

If you believe you found a security vulnerability in OMK or another package in
this repository, please report it privately through
[GitHub Security Advisories](https://github.com/dmae97/omk/security/advisories/new)
for this repository.

Please include:

- A description of the issue and its impact
- Steps to reproduce, proof of concept, or relevant logs
- Affected package, version, commit, or configuration
- Any known mitigations

Do not open a public issue for security-sensitive reports.  We will review
reports and coordinate disclosure as appropriate.

## Scope

Security issues in the distributed packages, command-line tools, APIs, and
repository code are in scope.  This includes an escape from the built-in bash
sandbox under its default `enforce` mode.

## Out Of Scope

- Local code execution outside the built-in bash sandbox (other file tools,
  extensions, skills, MCP servers), and bash run with `OMK_BASH_SANDBOX=audit`
  or `off`
- Behavior of OMK extensions or skills installed by the user
- Risks from working in untrusted repositories
- Risks from installing untrusted extensions, skills, packages, or tools
- Issues caused by non trustworthy MITM proxies
- Public internet exposure of an OMK installation
- Prompt injection attacks
- Exposed secrets that are third-party/user-controlled credentials
- Reports requiring the ability to create, modify, delete, or replace files,
  directories, symlinks, environment variables, shell configuration, or other
  user-controlled local state on the target machine. This includes `~/.omk`,
  `~/.omk/agent/models.json`, workspace files, `AGENTS.md`, skills, extensions,
  extension configuration, dotfiles, and files synchronized through NFS, roaming
  profiles, or dotfile managers, unless the report shows how OMK itself grants
  that access.
- Issues caused by intentionally weakened user configuration.
- Resource/DOS claims that require trusted local input/config against the OMK coding agent.
- Reports about malicious model output.
- User-approved or user-initiated local actions presented as vulnerabilities.

## Notes for Reporters

The most useful reports show a current, reproducible security boundary bypass
with demonstrated impact.  Reports that only show expected local-agent behavior,
prompt injection, or a malicious trusted extension/skill are not security
vulnerabilities under this model.

For example, a report showing that malicious contents written to a trusted OMK
configuration file cause OMK to execute commands, load attacker-controlled tools,
send credentials to an attacker-controlled endpoint, or otherwise change behavior
is out of scope.

When possible, include the exact affected path, package version or commit SHA,
configuration, and a proof of concept against the latest release or latest
`main`.  For dependency reports, include evidence that the shipped dependency is
affected and that the issue is reachable through OMK.  For exposed-secret reports,
include evidence that the credential belongs to this project or grants access to
its repository, release or package-publishing accounts.
