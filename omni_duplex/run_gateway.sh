#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
# uv 读取本机配置，仓库只提交无凭据的示例文件。
exec uv run --env-file "${OMNI_ENV_FILE:-.env.local}" python -m uvicorn \
  src.omni_duplex_gateway.app:app --host 127.0.0.1 --port "${OMNI_PORT:-8090}"
