# OmniDuplex

OmniDuplex 是一个支持图片、文字和全双工语音的多模态聊天工作区。浏览器通过本机 WebSocket 代理连接 Omni 模型。项目还提供独立的 HTTP/SSE 网关。

## 看图提问，开口追问

上传一张骑行图，先用文字问周末的总里程，再让助手读出每天的数据。播报时插话问「哪天骑得最远？」助手停下播报，沿用同一张图回答「周六，48 公里」。

[![在同一段对话里上传图片、打字提问、切换语音并打断播报。点击查看有声实录](docs/media/walkthrough.gif)](docs/media/walkthrough.mp4)

**[28 秒有声实录](docs/media/walkthrough.mp4)** · [桌面和手机截图](docs/DEMO.md) · [下载示例图](docs/media/rides.png)

动图已加速。启动本机代理后，打开右上角的「更多选项 → 使用演示」可播放原速录像、开启中文字幕，或把示例图加入草稿。

| 浅色首页 | 深色图表问答 |
| :---: | :---: |
| [![浅色首页和多模态输入框](docs/media/home.png)](docs/media/home.png) | [![从骑行图提取数据并生成表格](docs/media/vision.png)](docs/media/vision.png) |

> 已联调 Qwen3-Omni 的 Duplex 接口。页面支持播放中插话、按轮次补字幕和断线回收。当前部署由服务端 VAD 判定一句话结束，实测每轮语音经常整段返回。物理设备、回声和多用户限制见[问题清单](docs/STATUS.md)。

## 项目亮点

- **同一对话里看图和说话**　上传、粘贴或拖入图片后，可以打字提问，也可以点击“配图说话”。仅发送文字和图片时不请求麦克风权限。
- **对话工作区**　支持浅色、深色和窄屏布局。可以新建和搜索对话、预览图片、复制回答和代码、导出对话文字。会话和草稿只保存在当前页面，可在同一页切换回来接着聊。
- **两种模型接入路径**　实时代理透传 Realtime WebSocket 事件；HTTP 网关适配 JSON、SSE、普通文本和 OpenAI 兼容请求。
- **流式音频链路**　浏览器采集单声道音频并编码为 PCM16，实时路径以 24 kHz 分片上行；收到音频增量后通过 Web Audio 排队播放。
- **打断与播放反馈**　立即停止本地排队音频，按响应 ID 隔离迟到的数据，并按浏览器音频时钟向支持的上游报告已播放位置。
- **双向字幕**　按用户消息 ID 和助手响应 ID 区分轮次。缺少原生字幕时，可用本机 SenseVoice 或 faster-whisper 补写。点击“改字重问”可以核对文字，手动发送为新问题。
- **通话诊断**　页面记录开口、提交、等待、收到音频和打断等事件，帮助区分未识别、未回答和播放问题。诊断区不记录对话正文或录音。
- **会话生命周期管理**　实时代理以单活动连接适配单槽位上游，新连接回收旧连接；断线和 120 秒无输入时释放会话。
- **多模态请求组装**　HTTP 网关支持音频片段、文本与图像帧；PCM 自动封装为 WAV，图像帧选取最新一帧进入请求。
- **可选工作流接口**　已提交的文本轮次可转发至外部 HTTP 接口；该接口故障以独立事件呈现，避免覆盖模型回答。
- **可复现开发入口**　独立依赖、锁文件、环境变量示例和 pytest 检查；远端 Token 由后端环境变量注入。

更详细的项目定位、设计取舍和亮点解读见[项目介绍](PROJECT_INTRO.md)。

## 架构

```mermaid
flowchart LR
    B[浏览器 · 图片 / 麦克风 / 文本 / 音频播放] <-->|Realtime 事件| P[FastAPI WebSocket 代理]
    P <-->|服务端凭据鉴权| O[Omni Realtime 服务]
    C[浏览器 / 自定义客户端] <-->|音频片段 / 文本 / 图像帧| G[HTTP 多模态网关]
    G <-->|JSON / SSE| H[Omni HTTP 服务]
    G -.可选文本轮次.-> W[外部工作流 API]
```

两条入口可以独立运行。HTTP 路径采用提交轮次后请求模型的方式，不能等同于模型原生流式输入；实时路径也要求上游实际支持对应的 Realtime 事件协议。

## 快速开始

远端环境参考[Qwen3-Omni 部署基线](docs/DEPLOYMENT.md)，已有兼容服务可直接启动本机代理。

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
uv run --locked --env-file .env.local python -m uvicorn omni_duplex.realtime_proxy:app \
  --host 127.0.0.1 --port 8765
```

打开 <http://127.0.0.1:8765/>。文字和图片可直接发送。点击“语音对话”并允许麦克风，即可边听边说。也可以先添加图片，再点击“配图说话”，等页面提示就绪后直接问图中的内容。建议先戴耳机，请助手讲故事，再在播报时问“三加五等于几”，检查旧声音是否停止、新问题是否单独成轮。

使用已配置阿里云 CLI 的 EAS 实例时，可以通过启动器读取运行中实例的地址和凭据。若上游没有输入转写，安装 `asr` 可选依赖并配置 `OMNI_LOCAL_ASR_MODEL`。示例见[启动与本机转写](omni_duplex/RUN_REALTIME_PROXY.md)。

`GET /healthz` 仅表示代理进程及活动连接状态，不代表模型音频已在用户设备成功播放。

### HTTP/SSE 多模态网关

```bash
uv run --locked --env-file .env.local python -m uvicorn src.omni_duplex_gateway.app:app \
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

开发测试还需 Node.js 20 以上。已安装本机转写时，以下 uv 命令需加 `--extra asr`。

```bash
uv run --locked pytest -q
node --test tests/realtime_ui.cjs tests/attachments.cjs tests/markdown.cjs tests/workspace.cjs
uv run --locked python -m compileall -q src omni_duplex
```

pytest 包含代理与模拟上游的真实 WebSocket 连接测试，以及分组运行的 Node 页面行为测试。单独运行 Node 命令方便查看逐个场景。检查真实模型及浏览器播放，可使用[双轮 Chrome 验收工具](docs/LIVE_AUDIO.md)。[验证记录](docs/VERIFICATION.md)分别列出离线、在线及尚未覆盖的场景。

## 目录

```text
omni_duplex/                实时代理、浏览器页面和说明
src/omni_duplex_gateway/    独立 HTTP/SSE 网关
tests/                     协议、会话、路由及页面事件行为测试
scripts/                   可选 Chrome 语音联调工具
docs/                      能力边界与验证记录
PROJECT_INTRO.md           中文项目介绍与亮点
.env.example               通用配置示例
```

当前版本仅面向单用户本机体验。代理没有面向公网的用户认证与多租户隔离，请保持回环地址绑定。
