# OmniDuplex

[![OmniDuplex。自己的 Omni 模型接上浏览器，看图就能聊，开口就能打断。](docs/media/github-cover.jpg)](docs/DEMO.md)

<p align="center">
  <a href="docs/media/walkthrough.mp4"><strong>▶ 28 秒有声实录</strong></a>
  &nbsp;·&nbsp;
  <a href="#快速开始"><strong>快速开始</strong></a>
  &nbsp;·&nbsp;
  <a href="docs/DEMO.md">界面图库</a>
  &nbsp;·&nbsp;
  <a href="#接入现有应用">接入现有应用</a>
  &nbsp;·&nbsp;
  <a href="LICENSE">MIT License</a>
</p>

**OmniDuplex 是一套接入 Omni 模型的浏览器实时对话框架。** 配上兼容的 Realtime WebSocket 服务，就能在同一段会话里发图片、打字、开口追问，也能边听边说，直接打断旧播报。浏览器端的麦克风采集、播放队列、字幕和打断逻辑都已实现。

## 一张图，三轮对话

先上传骑行图，用文字问周末总里程。接着开麦，请助手读出每天的数据。播报时直接插话问「哪天骑得最远？」助手停下旧播报，接着回答「周六，48 公里」。

[![操作精华。图表问答、语音追问、播报途中插话](docs/media/github-highlight.gif)](docs/media/walkthrough.mp4)

动图剪自真实浏览器联调。原速录像保留完整声音，提问使用合成语音，回答由 Qwen3-Omni 生成。[有声原片](docs/media/walkthrough.mp4) · [同款示例图](docs/media/rides.png) · [实测记录](docs/VERIFICATION.md)

## 快速开始

准备 [uv](https://docs.astral.sh/uv/) 和 Python 3.11+。先用本机回放看效果，再按需连接模型。

### 先看演示

```bash
git clone https://github.com/haimianxing/omni-duplex.git
cd omni-duplex
uv run --locked python -m uvicorn omni_duplex.realtime_proxy:app --host 127.0.0.1 --port 8765
```

打开 [本机演示页](http://127.0.0.1:8765/?demo=1)。可以播放录像、开中文字幕，也可以把示例图放到输入框里。回放不需要 GPU、模型凭据或麦克风权限。

### 再接自己的模型

准备支持 **Realtime Duplex 事件协议**的服务，如已经联调过的 Qwen3-Omni + vLLM-Omni。复制 `.env.example` 到 `.env.local`，按示例填写 `OMNI_UPSTREAM_WS` 和 `OMNI_SERVICE_TOKEN`。结束上一步的进程，再启动。

```bash
uv run --locked --env-file .env.local python -m uvicorn omni_duplex.realtime_proxy:app --host 127.0.0.1 --port 8765
```

打开 [对话工作区](http://127.0.0.1:8765/)，加图后点击「配图说话」。体验打断时可以先戴耳机，请助手讲个故事，然后在它还在说时问「三加五等于几？」。阿里云 EAS 接入和可选中文转写配置见[本机代理指南](omni_duplex/RUN_REALTIME_PROXY.md)和[模型部署基线](docs/DEPLOYMENT.md)。

## 接入现有应用

```mermaid
flowchart LR
    B[浏览器：图文、麦克风、播放] <-->|Realtime WebSocket| P[本机实时代理]
    P <-->|模型事件、服务端鉴权| O[Omni Realtime 服务]
    C[现有应用] <-->|多模态轮次| G[独立 HTTP/SSE 网关]
    G <-->|模型请求和流式文本| H[Omni HTTP 服务]
```

| 你想实现 | 从这里开始 |
| --- | --- |
| **给已有 Omni 模型加一个语音助手** | 实时代理提供 24 kHz PCM16 分片上行、Web Audio 播放、语音打断和上下文延续。详见[代理指南](omni_duplex/RUN_REALTIME_PROXY.md)。 |
| **把交互逻辑接到自己的前端** | 按消息和响应 ID 管理字幕、播放状态和迟到事件，可选 SenseVoice 或 faster-whisper 本机转写。详见[浏览器实现](omni_duplex/web/realtime.js)和[会话管理](omni_duplex/README_SESSION_MANAGEMENT.md)。 |
| **接入现有 HTTP 模型或工作流** | HTTP/SSE 网关独立运行，可按轮提交图片、音频和文本，并将所选文本轮次转给外部工作流。详见[网关协议](omni_duplex/README.md)。 |

<details>
<summary>启动独立 HTTP/SSE 网关</summary>

在 `.env.local` 配置 `OMNI_SERVICE_URL` 和 `OMNI_SERVICE_TOKEN`，启动后打开[网关演示页](http://127.0.0.1:8090/api/omni/demo)。

```bash
uv run --locked --env-file .env.local python -m uvicorn src.omni_duplex_gateway.app:app --host 127.0.0.1 --port 8090
```

网关以提交的轮次请求模型。浏览器演示可通过系统语音朗读文字。原生语音输入与输出使用上面的实时代理。

</details>

### 当前验证范围

本机已用 Qwen3-Omni 验证看图、图文转语音、按轮字幕、播报中插话和会话回收。上游负责 VAD 断句，当前联调部署多次以整轮音频返回，首包延迟和输出粒度取决于上游。代理面向本机单用户使用，请绑定回环地址。设备回声、端到端延迟和多用户接入仍有待验证。[已知限制](docs/STATUS.md) · [验证记录](docs/VERIFICATION.md)

## 参与开发

遇到接入问题或希望适配其他 Omni 服务，欢迎在 Issues 里附上模型版本、所用协议和最短复现步骤。页面的「通话诊断」可查看建立连接、提交、收到音频、打断等事件。[提交 Issue](https://github.com/haimianxing/omni-duplex/issues/new)

开发测试使用 Node.js 20+ 和 uv。

```bash
uv run --locked pytest -q
node --test tests/realtime_ui.cjs tests/attachments.cjs tests/markdown.cjs tests/workspace.cjs
```

[项目介绍](PROJECT_INTRO.md) · [真实语音联调工具](docs/LIVE_AUDIO.md) · [手机与桌面高清截图](docs/DEMO.md)
