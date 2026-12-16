# 启动 Realtime 体验代理

需要 Python 3.11 以上、uv 和提供 Duplex WebSocket 的 Qwen3-Omni 服务。当前页面按模型名 `Qwen3-Omni-30B` 发送会话配置。普通 HTTP 聊天补全端点无法处理该协议。

## 方式一　通过阿里云 CLI 接入已运行的 EAS 服务

本机配置好 `aliyun` 的访问权限后，在仓库根目录运行以下命令。将大写占位符替换为对应值，使用默认凭据配置时可省略 `--profile`。

```bash
uv sync --locked
uv run --locked python -m omni_duplex.eas_launcher \
  --region YOUR_REGION --service YOUR_SERVICE --profile YOUR_PROFILE
```

启动器只查询现有运行实例，校验服务名、地域和公网域名，从内存向代理传递 Token，并通过 WSS 连接。它不会替你启动、扩容、重启或停掉云端实例。自定义域名、专有网络或其他提供商请用方式二。

## 方式二　手动配置

将仓库根目录的 `.env.example` 复制为 `.env.local`，仅在本机填写以下两项。远端使用 TLS，浏览器只连接本机代理。

```dotenv
OMNI_SERVICE_TOKEN=your-token
OMNI_UPSTREAM_WS=wss://your-omni-service.example/v1/realtime?duplex=1&model=Qwen3-Omni-30B
```

```bash
uv run --locked --env-file .env.local python -m uvicorn omni_duplex.realtime_proxy:app \
  --host 127.0.0.1 --port 8765
```

## 可选的本机中文字幕

如果上游只回答问题，不返回用户转写，可启用 faster-whisper。先安装依赖并准备本机模型。以下下载命令只需首次联网执行，已有完整模型目录可以跳过下载。

```bash
uv sync --locked --extra asr
uv run --locked --extra asr python -c 'from faster_whisper import WhisperModel; WhisperModel("small", device="cpu", compute_type="int8")'
```

再使用以下任一入口。运行时仅读取缓存，也可以把 `small` 换成包含 `model.bin`、词表和分词器的绝对目录。后续运行 uv 命令时保留 `--extra asr`，以免同步环境时移除可选依赖。

```bash
OMNI_LOCAL_ASR_MODEL=small uv run --locked --extra asr python -m omni_duplex.eas_launcher \
  --region YOUR_REGION --service YOUR_SERVICE --profile YOUR_PROFILE

# 或在 .env.local 设置 OMNI_LOCAL_ASR_MODEL=small，再执行
uv run --locked --extra asr --env-file .env.local python -m uvicorn omni_duplex.realtime_proxy:app \
  --host 127.0.0.1 --port 8765
```

## 体验与排查

打开 <http://127.0.0.1:8765/>，点击“开始对话”，授权麦克风。先用耳机试讲，再在助手说话时提一个新问题。如果浏览器暂停音频，点击“恢复声音”。拒绝麦克风授权时仍可输入文字。

- `/healthz` 返回代理是否运行及是否有活动连接。建立模型会话、生成语音和设备发声需要分别检查。
- 实时代理仅供单用户本机使用。新连接会替换旧连接，使用单个 Uvicorn 工作进程。
- 代理不保存录音。麦克风音频和文字会传给配置的模型服务，本机转写只为用户补字幕。
- 可使用[双轮 Chrome 验收工具](../docs/LIVE_AUDIO.md)检查真实音频信号。其他局限见[已知问题](../docs/STATUS.md)。
