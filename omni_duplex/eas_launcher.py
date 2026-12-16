"""从阿里云 CLI 读取已运行的 EAS 服务，在本机启动体验代理。"""
import argparse
import json
import os
import re
import subprocess
from urllib.parse import urlsplit

import uvicorn


def resolve(name: str, region: str, profile: str | None) -> dict[str, str]:
    command = ["aliyun"]
    if profile:
        command.extend(["--profile", profile])
    command.extend(["--region", region, "eas", "describe-service",
                    "--cluster-id", region, "--service-name", name])
    # 不把原始服务详情写入文件或控制台，其中包含服务凭据。
    raw = subprocess.check_output(command, stderr=subprocess.DEVNULL, timeout=20)
    service = json.loads(raw)
    if service.get("ServiceName") != name or not service.get("AccessToken"):
        raise ValueError("请核对服务名称和读取服务凭据的权限。")
    if service.get("Status") != "Running" or not service.get("RunningInstance"):
        raise ValueError("模型尚未就绪，请在实例进入 Running 后重试。")
    endpoint = urlsplit(service.get("InternetEndpoint", ""))
    path = f"/api/predict/{name}"
    if (not re.fullmatch(r"[a-z0-9-]+", region)
            or not re.fullmatch(r"[a-zA-Z0-9_-]+", name)
            or not re.fullmatch(r"[a-z0-9-]+\." + re.escape(region) + r"\.pai-eas\.aliyuncs\.com", endpoint.netloc)
            or endpoint.scheme not in {"http", "https"} or endpoint.path.rstrip("/") != path
            or endpoint.query or endpoint.fragment):
        raise ValueError("服务公网地址与所选区域或服务不匹配。")
    return {
        "OMNI_UPSTREAM_WS": f"wss://{endpoint.netloc}{path}/v1/realtime?duplex=1&model=Qwen3-Omni-30B",
        "OMNI_SERVICE_TOKEN": service["AccessToken"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service", required=True)
    parser.add_argument("--region", required=True)
    parser.add_argument("--profile")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    try:
        os.environ.update(resolve(args.service, args.region, args.profile))
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        parser.error("无法查询 EAS，请检查 aliyun CLI 安装、登录状态和服务访问权限。")
    except ValueError as exc:
        parser.error(str(exc))
    uvicorn.run("omni_duplex.realtime_proxy:app", host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
