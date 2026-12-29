#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)

if [ "$#" -eq 1 ] && [ "$1" = "--uninstall" ]; then
    exec python3 -B "$script_dir/uninstall.py"
fi
if [ "$#" -ne 0 ]; then
    printf '%s\n' 'Usage: install.sh [--uninstall]' >&2
    exit 2
fi

if codex plugin marketplace add "$script_dir"; then
    :
else
    status=$?
    printf '%s\n' 'Local marketplace registration failed' >&2
    exit "$status"
fi

if codex plugin add pirten@pirten-local; then
    :
else
    status=$?
    printf '%s\n' 'Plugin installation failed' >&2
    exit "$status"
fi
