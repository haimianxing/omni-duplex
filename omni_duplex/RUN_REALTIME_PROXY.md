# 启动 Realtime 体验代理

在仓库根目录配置 `.env.local`：

```dotenv
OMNI_SERVICE_TOKEN=your-token
OMNI_UPSTREAM_WS=wss://your-omni-service.example/v1/realtime?duplex=1&model=Qwen3-Omni-30B
```

启动：

```bash
uv sync --locked
uv run --env-file .env.local python -m uvicorn omni_duplex.realtime_proxy:app --host 127.0.0.1 --port 8765
```

打开 <http://127.0.0.1:8765/>。新连接、浏览器断线和 120 秒无输入会触发上游回收。上游必须支持页面使用的 Realtime 事件；普通 `/v1/chat/completions` 服务不能直接代替 WebSocket 服务。

当前为单用户开发入口；实际播报、转写轮次与打断仍应按[验收清单](../docs/STATUS.md)验证。
