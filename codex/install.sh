#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)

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
