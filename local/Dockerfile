# One image for the local stack (local/compose.yaml): the app, the chain setup tools and the
# Vyper 0.4.3 build the setup verifies the mint controller against. Usage is in local/run.sh.
FROM ghcr.io/astral-sh/uv:0.13.4 AS uv

FROM node:24.16.0-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends jq && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY pyproject.toml uv.lock ./
ENV UV_PYTHON_INSTALL_DIR=/opt/python UV_LINK_MODE=copy UV_NO_CACHE=1
RUN --mount=from=uv,source=/uv,target=/usr/local/bin/uv uv sync --frozen
COPY . .
# The controller's creation bytecode is built here; the committed ABI must come out unchanged.
RUN cp contracts/MintController.abi.json /tmp/abi.json && \
  .venv/bin/python -I -B contracts/build.py && \
  cmp /tmp/abi.json contracts/MintController.abi.json && \
  .venv/bin/python -I -B contracts/build.py --verify > /dev/null && \
  install -d -o node -g node -m 0700 /state && \
  install -d -o node -g node -m 0755 /dbpass /web
USER node
ENV NODE_ENV=production npm_config_offline=true npm_config_cache=/tmp/npm
ENTRYPOINT ["/bin/bash", "local/run.sh"]
