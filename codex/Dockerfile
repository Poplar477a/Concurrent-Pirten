FROM node:22-bookworm-slim
ARG CODEX_VERSION=0.180.0
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 python-is-python3 ripgrep \
 && npm install -g @openai/codex@${CODEX_VERSION} && codex --version && apt-get clean
USER node
WORKDIR /home/node
