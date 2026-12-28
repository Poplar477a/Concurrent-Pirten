#!/usr/bin/env bash
set -euo pipefail
umask 077

export HOME="${HOME:-/home/node}"
PIRTEN_SLOT="${PIRTEN_SLOT:-}"
if [[ -n "$PIRTEN_SLOT" ]]; then
  export TMPDIR="/tmp/wt-${PIRTEN_SLOT}"
  mkdir -p "$TMPDIR"
fi
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_CACHE_HOME="$HOME/.cache"
export XDG_DATA_HOME="$HOME/.local/share"
mkdir -p "$HOME/.config" "$HOME/.cache" "$HOME/.local/share"

PIRTEN_SOCK="/run/pirten-sock/pirten.sock"
TEST_SOCK="/run/pirten-sock/test_api.sock"
DOWNLOAD_SOCK="/run/pirten-sock/download.sock"
PIRTEN_LOCAL_PORT="${PIRTEN_LOCAL_PORT:-18080}"
TEST_LOCAL_PORT="${TEST_LOCAL_PORT:-18081}"
DOWNLOAD_LOCAL_PORT="${DOWNLOAD_LOCAL_PORT:-18082}"
PIRTEN_MODEL="${PIRTEN_MODEL:-gpt-6.3-astra}"
TEST_LLM_MODEL="${TEST_LLM_MODEL:-deepseek/deepseek-v4.1-flash}"
PIRTEN_TOOL="${PIRTEN_TOOL:-codex}"
PIRTEN_DIRECT_NETWORK="${PIRTEN_DIRECT_NETWORK:-0}"
PIRTEN_DIRECT_BASE_URL="${PIRTEN_DIRECT_BASE_URL:-https://free.pirten.com}"
PIRTEN_AUTO_MODE="${PIRTEN_AUTO_MODE:-0}"
PIRTEN_REASONING_EFFORT="${PIRTEN_REASONING_EFFORT:-}"
DUMMY_TOKEN="placeholder"

PY_BIN="$(command -v python3 || command -v python)"

BRIDGE_PID=""
cleanup() {
  if [[ -n "$BRIDGE_PID" ]]; then
    kill "$BRIDGE_PID" 2>/dev/null || true
    wait "$BRIDGE_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

ROUTES=()
if [[ "$PIRTEN_DIRECT_NETWORK" != "1" ]]; then
  if [[ -S "$PIRTEN_SOCK" ]]; then
    ROUTES+=(--route "127.0.0.1:${PIRTEN_LOCAL_PORT}=${PIRTEN_SOCK}")
  fi
  if [[ -S "$TEST_SOCK" ]]; then
    ROUTES+=(--route "127.0.0.1:${TEST_LOCAL_PORT}=${TEST_SOCK}")
  fi
  if [[ -S "$DOWNLOAD_SOCK" ]]; then
    ROUTES+=(--route "127.0.0.1:${DOWNLOAD_LOCAL_PORT}=${DOWNLOAD_SOCK}")
  fi

  if [[ ${#ROUTES[@]} -gt 0 ]]; then
    "$PY_BIN" /opt/pirten-runtime/bridge.py loopback "${ROUTES[@]}" &
    BRIDGE_PID=$!
    "$PY_BIN" - "$PIRTEN_LOCAL_PORT" "$TEST_LOCAL_PORT" "$DOWNLOAD_LOCAL_PORT" "$PIRTEN_SOCK" "$TEST_SOCK" "$DOWNLOAD_SOCK" <<'PY'
import os, socket, stat, sys, time
ports = [int(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])]
socks = [sys.argv[4], sys.argv[5], sys.argv[6]]
checks = [p for p, s in zip(ports, socks) if os.path.exists(s) and stat.S_ISSOCK(os.stat(s).st_mode)]
deadline = time.monotonic() + 5.0
for port in checks:
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                break
        except OSError:
            time.sleep(0.05)
PY
  fi

  # Air-gapped mode: never store real keys in container; point clients strictly to 127.0.0.1.
  if [[ -S "$TEST_SOCK" ]]; then
    export DIP_V4_LLM_BASE_URL="http://127.0.0.1:${TEST_LOCAL_PORT}/v1"
    export DIP_V4_LLM_MODEL="$TEST_LLM_MODEL"
    export LLM_BASE_URL="http://127.0.0.1:${TEST_LOCAL_PORT}/v1"
    export LLM_MODEL="$TEST_LLM_MODEL"
    export LLM_API_KEY="$DUMMY_TOKEN"
    if [[ ! -S "$PIRTEN_SOCK" ]]; then
      export OPENAI_BASE_URL="http://127.0.0.1:${TEST_LOCAL_PORT}/v1"
      export OPENAI_API_KEY="$DUMMY_TOKEN"
    fi
  fi

  if [[ -S "$DOWNLOAD_SOCK" ]]; then
    export DOWNLOAD_PROXY_URL="http://127.0.0.1:${DOWNLOAD_LOCAL_PORT}"
    export HTTP_PROXY="http://127.0.0.1:${DOWNLOAD_LOCAL_PORT}"
    export HTTPS_PROXY="http://127.0.0.1:${DOWNLOAD_LOCAL_PORT}"
    export http_proxy="http://127.0.0.1:${DOWNLOAD_LOCAL_PORT}"
    export https_proxy="http://127.0.0.1:${DOWNLOAD_LOCAL_PORT}"
    export NO_PROXY="127.0.0.1,localhost"
    export no_proxy="127.0.0.1,localhost"
  fi
fi

if [[ $# -gt 0 ]]; then
  exec "$@"
fi

if [[ "$PIRTEN_DIRECT_NETWORK" == "1" ]]; then
  API_BASE_ROOT="${PIRTEN_DIRECT_BASE_URL%/}"
  if [[ "$API_BASE_ROOT" == */v1 ]]; then
    API_BASE_V1="$API_BASE_ROOT"
  else
    API_BASE_V1="${API_BASE_ROOT}/v1"
  fi
  API_KEY_ENV_NAME="PIRTEN_API_KEY"
  ACTIVE_KEY="${PIRTEN_API_KEY:-}"
  MODE_DESC="目录隔离 + 直连联网模式（仅挂载 /workspace，直连 ${API_BASE_ROOT}）"
else
  API_BASE_ROOT="http://127.0.0.1:${PIRTEN_LOCAL_PORT}"
  API_BASE_V1="http://127.0.0.1:${PIRTEN_LOCAL_PORT}/v1"
  API_KEY_ENV_NAME="PIRTEN_LOCAL_DUMMY_TOKEN"
  ACTIVE_KEY="$DUMMY_TOKEN"
  export PIRTEN_LOCAL_DUMMY_TOKEN="$DUMMY_TOKEN"
  MODE_DESC="零外网(--network none) + 零内置密钥就绪（仅经 127.0.0.1:${PIRTEN_LOCAL_PORT} 本地转发）"
fi

APPROVAL_POLICY="on-request"
if [[ "$PIRTEN_AUTO_MODE" == "1" ]]; then
  APPROVAL_POLICY="never"
fi

case "$PIRTEN_TOOL" in
  codex)
    if [[ -n "$PIRTEN_SLOT" ]]; then
      export CODEX_HOME="$HOME/.codex-wt/${PIRTEN_SLOT}"
    else
      export CODEX_HOME="$HOME/.codex"
    fi
    mkdir -p "$CODEX_HOME" "$CODEX_HOME/skills/session-handoff"
    if [[ -f /opt/pirten-runtime/codex-AGENTS.md ]]; then
      cp -f /opt/pirten-runtime/codex-AGENTS.md "$CODEX_HOME/AGENTS.md"
    fi
    if [[ -f /opt/pirten-runtime/skills/session-handoff/SKILL.md ]]; then
      cp -f /opt/pirten-runtime/skills/session-handoff/SKILL.md "$CODEX_HOME/skills/session-handoff/SKILL.md"
    fi
    {
      echo "model = \"${PIRTEN_MODEL}\""
      echo "model_provider = \"pirten\""
      if [[ -n "$PIRTEN_REASONING_EFFORT" ]]; then
        echo "model_reasoning_effort = \"${PIRTEN_REASONING_EFFORT}\""
        echo "model_reasoning_summary = \"detailed\""
      fi
      echo "approval_policy = \"${APPROVAL_POLICY}\""
      echo "sandbox_mode = \"danger-full-access\""
      echo ""
      echo "[model_providers.pirten]"
      echo "name = \"Pirten\""
      echo "base_url = \"${API_BASE_V1}\""
      echo "wire_api = \"responses\""
      echo "supports_websockets = false"
      echo "env_key = \"${API_KEY_ENV_NAME}\""
    } > "$CODEX_HOME/config.toml"
    export OPENAI_API_KEY="$ACTIVE_KEY"
    export OPENAI_BASE_URL="$API_BASE_V1"
    echo "[AirgapBox] ${MODE_DESC}"
    if [[ "$PIRTEN_DIRECT_NETWORK" != "1" && -S "$DOWNLOAD_SOCK" ]]; then
      echo "[AirgapBox] 独立下载代理已启用：HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:${DOWNLOAD_LOCAL_PORT}（白名单+防SSRF+64KiB上行熔断）"
    fi
    exec codex
    ;;
  claude)
    mkdir -p "$HOME/.claude"
    cat > "$HOME/.claude.json" <<'EOF'
{"hasCompletedOnboarding":true}
EOF
    cat > "$HOME/.claude/settings.json" <<EOF
{
  "env": {
    "ANTHROPIC_BASE_URL": "${API_BASE_ROOT}",
    "ANTHROPIC_MODEL": "${PIRTEN_MODEL}",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "${PIRTEN_MODEL}",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "${PIRTEN_MODEL}",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "${PIRTEN_MODEL}",
    "ANTHROPIC_SMALL_FAST_MODEL": "${PIRTEN_MODEL}",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  }
}
EOF
    export ANTHROPIC_BASE_URL="$API_BASE_ROOT"
    export ANTHROPIC_AUTH_TOKEN="$ACTIVE_KEY"
    export ANTHROPIC_MODEL="${PIRTEN_MODEL}"
    export ANTHROPIC_DEFAULT_SONNET_MODEL="${PIRTEN_MODEL}"
    export ANTHROPIC_DEFAULT_OPUS_MODEL="${PIRTEN_MODEL}"
    export ANTHROPIC_DEFAULT_HAIKU_MODEL="${PIRTEN_MODEL}"
    export ANTHROPIC_SMALL_FAST_MODEL="${PIRTEN_MODEL}"
    export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
    unset PIRTEN_API_KEY || true
    echo "[AirgapBox] ${MODE_DESC}"
    if [[ "$PIRTEN_AUTO_MODE" == "1" ]]; then
      exec claude --dangerously-skip-permissions
    fi
    exec claude
    ;;
  opencode)
    mkdir -p "$HOME/.config/opencode"
    cat > "$HOME/.config/opencode/opencode.json" <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "provider": {
    "pirten": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Pirten",
      "options": {
        "baseURL": "${API_BASE_V1}",
        "apiKey": "{env:${API_KEY_ENV_NAME}}"
      },
      "models": {
        "${PIRTEN_MODEL}": {
          "name": "${PIRTEN_MODEL}"
        }
      }
    }
  },
  "model": "pirten/${PIRTEN_MODEL}",
  "small_model": "pirten/${PIRTEN_MODEL}"
}
EOF
    export OPENCODE_CONFIG="$HOME/.config/opencode/opencode.json"
    export OPENAI_API_KEY="$ACTIVE_KEY"
    export OPENAI_BASE_URL="$API_BASE_V1"
    echo "[AirgapBox] ${MODE_DESC}"
    exec opencode
    ;;
  shell)
    echo "[AirgapBox] ${MODE_DESC}"
    if [[ "$PIRTEN_DIRECT_NETWORK" != "1" && -S "$PIRTEN_SOCK" ]]; then
      export OPENAI_BASE_URL="http://127.0.0.1:${PIRTEN_LOCAL_PORT}/v1"
      export OPENAI_API_KEY="$DUMMY_TOKEN"
      export ANTHROPIC_BASE_URL="http://127.0.0.1:${PIRTEN_LOCAL_PORT}"
      export ANTHROPIC_AUTH_TOKEN="$DUMMY_TOKEN"
      echo "[AirgapBox] Pirten 训练 API 本地入口：http://127.0.0.1:${PIRTEN_LOCAL_PORT} (model=${PIRTEN_MODEL}，密钥仅存宿主机内存)"
    fi
    if [[ "$PIRTEN_DIRECT_NETWORK" != "1" && -S "$TEST_SOCK" ]]; then
      echo "[AirgapBox] 测试 API 本地入口：http://127.0.0.1:${TEST_LOCAL_PORT}/v1 (LLM_MODEL=${TEST_LLM_MODEL}，密钥仅存宿主机内存)"
    fi
    if [[ "$PIRTEN_DIRECT_NETWORK" != "1" && -S "$DOWNLOAD_SOCK" ]]; then
      echo "[AirgapBox] 独立下载代理本地入口：http://127.0.0.1:${DOWNLOAD_LOCAL_PORT} (HTTP_PROXY/HTTPS_PROXY 已配，NO_PROXY=127.0.0.1,localhost)"
    fi
    exec bash
    ;;
  *)
    echo "[AirgapBox] 不支持的工具：$PIRTEN_TOOL" >&2
    exit 2
    ;;
esac
