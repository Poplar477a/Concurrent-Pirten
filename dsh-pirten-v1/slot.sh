#!/bin/sh
umask 0077
test -n "${TMPDIR:-}" || exit 44
exit_tmp="$TMPDIR/exit.tmp.$$"
# Record preflight and agent exits alike; cleanup never starts the agent.
trap 'rc=$?; printf "%s\n" "$rc" >"$exit_tmp"; mv "$exit_tmp" "$TMPDIR/exit.code"' EXIT
test "$TMPDIR" = "/tmp/wt-$(basename "$(dirname "$PWD")")-$PIRTEN_SLOT" || exit 44
"$TMPDIR/in-scratch" sh -ec 'probe=$(mktemp ./probe.XXXXXXXX); test -w "$probe"; unlink "$probe"' || exit 44
mkdir "$CODEX_HOME/started-once"
test ! -e "$CODEX_HOME/sessions"
test "$(git rev-parse --show-toplevel)" = "$PWD"
test -s "$TMPDIR/prompt"
test -s "HANDOFF-$PIRTEN_SLOT.md"
rc=0
timeout -k 15s 35m codex exec --dangerously-bypass-approvals-and-sandbox --no-subagents --trust --effort high -o "$TMPDIR/last_message_t1.txt" - < "$TMPDIR/prompt" > "$TMPDIR/agent.out" 2> "$TMPDIR/agent.err" || rc=$?
exit "$rc"
