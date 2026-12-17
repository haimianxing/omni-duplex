"""启动固定版本的官方 Web UI，在服务端注入同一 Omni 后端的鉴权。"""
import argparse
import os
import sys
from pathlib import Path
from types import SimpleNamespace

import uvicorn
import websockets

from omni_duplex.eas_launcher import resolve


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="已检出的 vLLM-Omni 源码根目录")
    parser.add_argument("--port", type=int, default=8768)
    parser.add_argument("--model", default="Qwen3-Omni-30B")
    parser.add_argument("--eas-service")
    parser.add_argument("--region", default="cn-beijing")
    parser.add_argument("--profile")
    args = parser.parse_args()
    settings = resolve(args.eas_service, args.region, args.profile) if args.eas_service else os.environ
    endpoint = settings.get("OMNI_UPSTREAM_WS")
    if not endpoint:
        parser.error("填写 OMNI_UPSTREAM_WS 或指定 --eas-service。")
    token = settings.get("OMNI_SERVICE_TOKEN")
    headers = {"Authorization": f"Bearer {token}"} if token else None
    sys.path.insert(0, str(args.source.resolve()))
    from examples.online_serving.realtime_web import server

    # 保留官方浏览器资源和本机转发。EAS 的凭据只进入云端连接的 HTTP 请求头。
    def connect(_local_backend_url, **kwargs):
        return websockets.connect(endpoint, additional_headers=headers, **kwargs)

    server.websockets = SimpleNamespace(connect=connect, ConnectionClosed=websockets.ConnectionClosed)
    app = server.build_app(ws_backend=f"ws://127.0.0.1:{args.port}", model=args.model,
                           profile="qwen3-turn", turn_mode="vad")
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False, log_level="warning")


if __name__ == "__main__":
    main()
