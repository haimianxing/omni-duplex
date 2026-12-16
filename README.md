# OmniDuplex

面向 Omni 模型的实时语音交互工程原型，包含浏览器语音页面、WebSocket 实时代理，以及独立的 HTTP/SSE 多模态网关。项目聚焦模型之外的交互链路：麦克风采集、音频播放、打断取消、会话回收与轮次展示。

> 当前版本为开发原型。已实现相关交互机制，但真实浏览器中仍有播报、转写轮次和打断竞态待验证；不应视作已完成生产验收的原生全双工模型。详见[能力与限制](docs/STATUS.md)。

## 项目亮点

- **两种模型接入路径**：实时代理透传 Realtime WebSocket 事件；HTTP 网关适配 JSON、SSE、普通文本和 OpenAI 兼容请求。
- **流式音频链路**：浏览器采集单声道音频并编码为 PCM16，实时路径以 24 kHz 分片上行；收到音频增量后通过 Web Audio 排队播放。
- **打断控制**：停止本地播放节点，发送 `response.cancel` 与 `output_audio_buffer.clear`，按响应 ID 避免重复取消。效果仍取决于上游协议与浏览器环境。
- **会话生命周期管理**：实时代理以单活动连接适配单槽位上游，新连接回收旧连接；断线和 120 秒无输入时释放会话。
- **多模态请求组装**：HTTP 网关支持音频片段、文本与图像帧；PCM 自动封装为 WAV，图像帧选取最新一帧进入请求。
- **可选工作流接口**：已提交的文本轮次可转发至外部 HTTP 接口；该接口故障以独立事件呈现，避免覆盖模型回答。
- **可复现开发入口**：独立依赖、锁文件、环境变量示例和 pytest 检查；远端 Token 由后端环境变量注入。

更详细的项目定位、设计取舍和亮点解读见[项目介绍](PROJECT_INTRO.md)。

## 架构

```mermaid
flowchart LR
    B[浏览器：麦克风 / 文本 / 音频播放] <-->|Realtime 事件| P[FastAPI WebSocket 代理]
    P <-->|服务端凭据鉴权| O[Omni Realtime 服务]
    C[浏览器 / 自定义客户端] <-->|音频片段 / 文本 / 图像帧| G[HTTP 多模态网关]
    G <-->|JSON / SSE| H[Omni HTTP 服务]
    G -.可选文本轮次.-> W[外部工作流 API]
```

两条入口可以独立运行。HTTP 路径采用提交轮次后请求模型的方式，不能等同于模型原生流式输入；实时路径也要求上游实际支持对应的 Realtime 事件协议。

## 快速开始

要求 Python 3.11+、`uv`、支持麦克风和 Web Audio 的浏览器，以及自行部署或提供的兼容 Omni 服务。仓库不包含模型权重或在线服务凭据。

```bash
git clone https://github.com/haimianxing/omni-duplex.git
cd omni-duplex
uv sync --locked
cp .env.example .env.local
# 编辑 .env.local，填写自己的服务地址与 Token
```

### 实时语音代理

```bash
uv run --env-file .env.local python -m uvicorn omni_duplex.realtime_proxy:app \
  --host 127.0.0.1 --port 8765
```

打开 <http://127.0.0.1:8765/>，点击“开始对话”并允许麦克风。页面使用服务端 VAD，支持文字输入。语音转写需要上游提供 `conversation.item.input_audio_transcription.completed`；若未提供，用户转写可能停留在占位状态。先用耳机核对播报，再测试外放与打断。

`GET /healthz` 仅表示代理进程及活动连接状态，不代表模型音频已在用户设备成功播放。

### HTTP/SSE 多模态网关

```bash
uv run --env-file .env.local python -m uvicorn src.omni_duplex_gateway.app:app \
  --host 127.0.0.1 --port 8090
```

打开 <http://127.0.0.1:8090/api/omni/demo>。该页面使用本地静音检测提交轮次，并可通过浏览器 `speechSynthesis` 播报文本；这种播报与 Omni 原生音频输出是两条不同路径。

| 接口 | 用途 |
| --- | --- |
| `GET /api/omni/healthz` | 网关进程和配置状态 |
| `GET /api/omni/readyz` | 请求上游探测，会调用模型 |
| `GET /api/omni/demo` | HTTP 网关浏览器 Demo |
| `WS /api/omni/ws?session_id=<id>` | 多模态轮次事件 |

协议细节见[网关说明](omni_duplex/README.md)，实时代理的生命周期说明见[会话管理](omni_duplex/README_SESSION_MANAGEMENT.md)。

## 验证

```bash
uv run pytest -q
python3 -m compileall -q src omni_duplex
```

现有检查覆盖请求组装、PCM/WAV、SSE 解析、异步取消、业务接口故障隔离、Demo 路由和前端部分源码约束。前端源码约束检查不等于浏览器行为测试；真实语音体验应按[验收清单](docs/STATUS.md)单独验证。

## 目录

```text
omni_duplex/                实时代理、浏览器页面和说明
src/omni_duplex_gateway/    独立 HTTP/SSE 网关
tests/                     协议、会话、路由及前端源码检查
docs/                      能力边界与验证记录
PROJECT_INTRO.md           中文项目介绍与亮点
.env.example               通用配置示例
```

当前版本默认单用户体验，没有外部访问鉴权与多租户隔离；启动命令绑定回环地址。后续计划包括按 item/response ID 完整管理轮次、真实浏览器音频回归、回声处理优化及多租户会话租约。
