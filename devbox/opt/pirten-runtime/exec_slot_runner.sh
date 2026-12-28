#!/usr/bin/env bash
set -euo pipefail
umask 077

SLOT="$1"
EFFORT="$2"
BASE_BRANCH="$3"
MODEL="$4"
BASE_URL="$5"
REPO_PATH="${6:-/workspace/document-parser}"
WS_KEY="${7:-}"

if [ -n "$WS_KEY" ]; then
  WT_BASE="/workspace-wt/${WS_KEY}"
  WT_DIR="${WT_BASE}/${SLOT}"
  BRANCH="wt/${WS_KEY}/${SLOT}"
  export TMPDIR="/tmp/wt-${WS_KEY}-${SLOT}"
  export CODEX_HOME="/root/.codex-wt/${WS_KEY}-${SLOT}"
else
  WT_BASE="/workspace-wt"
  WT_DIR="${WT_BASE}/${SLOT}"
  BRANCH="wt/${SLOT}"
  export TMPDIR="/tmp/wt-${SLOT}"
  export CODEX_HOME="/root/.codex-wt/${SLOT}"
fi
export HOME="/root"
export PIRTEN_SLOT="${SLOT}"
export OPENBLAS_NUM_THREADS=1
export OMP_NUM_THREADS=1
export TEST_DATASET_DIR="/test-dataset"

mkdir -p "$WT_BASE" "$TMPDIR" "$CODEX_HOME" "$CODEX_HOME/skills/session-handoff"
if [ ! -s /opt/pirten-runtime/codex-AGENTS.md ] || [ ! -s /opt/pirten-runtime/skills/session-handoff/SKILL.md ]; then
  echo "[ExecSlot:${SLOT}] ABORT: mandatory codex-AGENTS.md or session-handoff/SKILL.md missing in /opt/pirten-runtime/" >&2
  exit 3
fi
cp -f /opt/pirten-runtime/codex-AGENTS.md "$CODEX_HOME/AGENTS.md"
cp -f /opt/pirten-runtime/skills/session-handoff/SKILL.md "$CODEX_HOME/skills/session-handoff/SKILL.md"

# Anti-empty-session hard guard: never invoke `codex exec` with empty or whitespace-only prompt
if [ ! -s "$TMPDIR/prompt_t1.txt" ] || ! grep -q '[^[:space:]]' "$TMPDIR/prompt_t1.txt"; then
  echo "[ExecSlot:${SLOT}] ABORT: prompt_t1.txt is missing or empty; refusing to create an empty Codex session." >&2
  exit 4
fi

if [ ! -e "$WT_DIR/.git" ]; then
  if git -C "$REPO_PATH" show-ref --verify --quiet "refs/heads/$BRANCH"; then
    git -C "$REPO_PATH" worktree add "$WT_DIR" "$BRANCH"
  else
    git -C "$REPO_PATH" worktree add -b "$BRANCH" "$WT_DIR" "$BASE_BRANCH"
  fi
fi

cat > "$CODEX_HOME/config.toml" <<EOF
model = "${MODEL}"
model_provider = "pirten"
model_reasoning_effort = "${EFFORT}"
model_reasoning_summary = "detailed"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[model_providers.pirten]
name = "Pirten"
base_url = "${BASE_URL}"
wire_api = "responses"
supports_websockets = false
env_key = "PIRTEN_API_KEY"
EOF

export OPENAI_API_KEY="$PIRTEN_API_KEY"
export OPENAI_BASE_URL="$BASE_URL"

cd "$WT_DIR"
echo "[ExecSlot:${SLOT}] Starting Turn 1 (branch=${BRANCH}, effort=${EFFORT}, model=${MODEL})..."
codex exec \
  --dangerously-bypass-approvals-and-sandbox \
  --no-subagents \
  --trust \
  --effort "$EFFORT" \
  --reasoning-summary detailed \
  -o "$TMPDIR/last_message_t1.txt" \
  - < "$TMPDIR/prompt_t1.txt"

if [ -s "$TMPDIR/prompt_t2.txt" ] && grep -q '[^[:space:]]' "$TMPDIR/prompt_t2.txt"; then
  CALLS_LINE="$(PIRTEN_SLOT="$SLOT" CODEX_HOME="$CODEX_HOME" python3 /opt/pirten-runtime/check_calls.py || true)"
  echo "[ExecSlot:${SLOT}] Post-Turn-1 telemetry: ${CALLS_LINE}"
  CALLS_NUM="$(printf '%s' "$CALLS_LINE" | sed -n 's/.*API_CALLS=\([0-9][0-9]*\).*/\1/p')"
  if [ -n "$CALLS_NUM" ] && [ "$CALLS_NUM" -lt 72 ]; then
    echo "[ExecSlot:${SLOT}] Starting Turn 2 via codex exec resume --last..."
    codex exec resume --last \
      --dangerously-bypass-approvals-and-sandbox \
      --effort "$EFFORT" \
      --reasoning-summary detailed \
      -o "$TMPDIR/last_message_t2.txt" \
      - < "$TMPDIR/prompt_t2.txt"
  else
    echo "[ExecSlot:${SLOT}] Skipping Turn 2 because API_CALLS=${CALLS_NUM:-unknown} >= 72."
  fi
fi

echo "[ExecSlot:${SLOT}] Final telemetry:"
PIRTEN_SLOT="$SLOT" CODEX_HOME="$CODEX_HOME" python3 /opt/pirten-runtime/check_calls.py || true
git -C "$WT_DIR" status --short --branch
git -C "$WT_DIR" log -n 2 --oneline