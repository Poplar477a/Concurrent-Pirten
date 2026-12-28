FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
      iproute2 \
      python3 \
      python3-pytest \
    && rm -rf /var/lib/apt/lists/*

# Pre-install all 3 CLIs at build time so runtime runs 100% under --network none
RUN npm install -g --no-fund --no-audit \
      @openai/codex \
      @anthropic-ai/claude-code \
    && (npm install -g --no-fund --no-audit @opencode/cli || npm install -g --no-fund --no-audit opencode-ai) \
    && npm cache clean --force

RUN mkdir -p /opt/pirten-runtime /workspace /run/pirten-sock \
    && chown node:node /workspace /run/pirten-sock

COPY bridge.py /opt/pirten-runtime/bridge.py
COPY sandbox-entrypoint.sh /opt/pirten-runtime/sandbox-entrypoint.sh
COPY codex-AGENTS.md /opt/pirten-runtime/codex-AGENTS.md

RUN sed -i 's/\r$//' /opt/pirten-runtime/sandbox-entrypoint.sh /opt/pirten-runtime/codex-AGENTS.md \
    && chmod 0555 /opt/pirten-runtime/bridge.py /opt/pirten-runtime/sandbox-entrypoint.sh \
    && chmod 0444 /opt/pirten-runtime/codex-AGENTS.md \
    && chown -R root:root /opt/pirten-runtime

USER node
WORKDIR /workspace
ENTRYPOINT ["/opt/pirten-runtime/sandbox-entrypoint.sh"]
