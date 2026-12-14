#!/usr/bin/env bash
# Owner-gated npm namespace cleanup script (Bash 3.2+ / macOS compatible).
# Defaults to dry-run; pass --execute only after owner approval and `npm whoami` verification.
set -euo pipefail

MODE="dry-run"
if [ "${1:-}" = "--execute" ]; then
	MODE="execute"
elif [ "${1:-}" != "" ] && [ "${1:-}" != "--dry-run" ]; then
	echo "Usage: bash scripts/deprecate-legacy-npm.sh [--dry-run | --execute]" >&2
	exit 2
fi

MSG_CANONICAL="Deprecated legacy package. Install the canonical OMK CLI instead: npm install -g open-multi-agent-kit (or curl -fsSL https://github.com/dmae97/omk/releases/latest/download/install.sh | sh)."
MSG_JAILBREAK="Deprecated experimental package unrelated to the fail-closed OMK CLI. Install open-multi-agent-kit instead."

if [ "$MODE" = "execute" ]; then
	if ! npm whoami >/dev/null 2>&1; then
		echo "Error: npm authentication required. Run 'npm login' and verify with 'npm whoami' first." >&2
		exit 1
	fi
fi

deprecate_pkg() {
	local pkg="$1"
	local msg="$2"
	local current
	current="$(npm view "$pkg" version deprecated --json 2>/dev/null || echo '{}')"
	echo "Package: $pkg"
	echo "  Current npm metadata: $current"
	if [ "$MODE" = "dry-run" ]; then
		echo "  Planned command: npm deprecate \"$pkg\" \"$msg\""
	else
		echo "  Executing: npm deprecate \"$pkg\" ..."
		npm deprecate "$pkg" "$msg"
	fi
}

echo "=== OMK Legacy npm Namespace Cleanup ($MODE) ==="
deprecate_pkg "oh-my-kimichan" "$MSG_CANONICAL"
deprecate_pkg "@oh-my-kimi/cli" "$MSG_CANONICAL"
deprecate_pkg "@dmae97/omk-jailbreak-v6" "$MSG_JAILBREAK"

if [ "$MODE" = "dry-run" ]; then
	echo ""
	echo "Dry-run complete. No registry changes were made."
	echo "Run 'npm whoami && bash scripts/deprecate-legacy-npm.sh --execute' with owner approval to apply."
fi
