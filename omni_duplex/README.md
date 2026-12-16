# HTTP/SSE 多模态网关

这是按轮次提交的兼容路径，与 [Realtime 代理](RUN_REALTIME_PROXY.md)独立。客户端在 WebSocket 中发送媒体片段，提交轮次后由网关转为 HTTP 请求。

## 启动

在仓库根目录执行：

```bash
uv sync --locked
uv run --env-file .env.local python -m uvicorn src.omni_duplex_gateway.app:app --host 127.0.0.1 --port 8090
```

配置 `OMNI_SERVICE_URL` 和 `OMNI_SERVICE_TOKEN`。配置示例见根目录 `.env.example`。浏览器入口为 <http://127.0.0.1:8090/api/omni/demo>。

## 客户端事件

```json
{"type":"audio_chunk","audio":"<base64 PCM16>","audio_mime":"audio/pcm","sample_rate":16000}
{"type":"video_frame","frame":"<base64 JPEG>","video_mime":"image/jpeg"}
{"type":"turn_commit","turn_id":"turn-1","text":"请描述刚才的声音"}
{"type":"interrupt","turn_id":"turn-1"}
```

媒体片段缓存在会话中；`turn_commit` 提交音频、最新图像帧及文字，`interrupt` 取消正在处理的请求。浏览器 Demo 提供麦克风和文字输入，没有视频采集 UI。

当模型返回文本时，Demo 可以用浏览器 `speechSynthesis` 播报。该路径不保证模型原生语音输出。

## 上游与扩展

支持 JSON、SSE 和普通文本响应，对 502/503/504 做有限重试。当服务根路径返回 404 时尝试 `/v1/chat/completions`。事件中的 `payload` 可以携带自定义请求体。

通过 `OMNI_FORWARD_BUSINESS_TURNS=true` 和 `OMNI_BUSINESS_CHAT_URL` 可将已提交的文本轮次转发到外部 HTTP 接口。桥接只定义接口请求格式，不附带业务系统；外部接口故障单独返回错误事件。
