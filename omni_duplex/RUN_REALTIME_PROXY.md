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

上游原文缺失时，可在本机为用户和助手补字幕。Omni 仍接收原始语音，识别结果不会自动变成另一条提问。以下两种识别器任选一种，运行时仅读取已下载的文件。后续 uv 命令保留 `--extra asr`。

### SenseVoice 中文转写

安装依赖并下载 [SenseVoice INT8 模型及词表](https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tree/main)。首次下载请使用空目录。以下命令适用于 macOS，校验通过后再启动代理。

```bash
uv sync --locked --extra asr
dir="$HOME/.cache/omni-duplex/sensevoice-2024-07-17"
mkdir -p "$dir"
base="https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main"
(
  set -e
  cd "$dir"
  for file in model.int8.onnx tokens.txt; do
    test -f "$file" || curl -fL --retry 3 "$base/$file" -o "$file"
  done
  shasum -a 256 -c <<'SHA'
c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51  model.int8.onnx
f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc  tokens.txt
SHA
) && OMNI_LOCAL_ASR_MODEL="sensevoice:$dir" uv run --locked --extra asr python -m omni_duplex.eas_launcher \
  --region YOUR_REGION --service YOUR_SERVICE --profile YOUR_PROFILE
```

手动启动时，在 `.env.local` 填写 `OMNI_LOCAL_ASR_MODEL=sensevoice:/绝对目录`，使用下方带 `--env-file` 的命令。SenseVoice 在 CPU 上运行。Silero VAD 先检查是否包含语音，仅影响本地字幕。用户断句仍由上游 VAD 决定。

### faster-whisper 中文转写

```bash
uv sync --locked --extra asr
uv run --locked --extra asr python -c 'from faster_whisper import WhisperModel; WhisperModel("small", device="cpu", compute_type="int8")'
```

再使用以下任一入口。可以把 `small` 换成包含 `model.bin`、词表和分词器的绝对目录。

```bash
OMNI_LOCAL_ASR_MODEL=small uv run --locked --extra asr python -m omni_duplex.eas_launcher \
  --region YOUR_REGION --service YOUR_SERVICE --profile YOUR_PROFILE

# 或在 .env.local 设置 OMNI_LOCAL_ASR_MODEL=small，再执行
uv run --locked --extra asr --env-file .env.local python -m uvicorn omni_duplex.realtime_proxy:app \
  --host 127.0.0.1 --port 8765
```

## 体验与排查

打开 <http://127.0.0.1:8765/>。新建对话后，按下表选择输入方式。

| 输入方式 | 操作 | 发送时机 |
| --- | --- | --- |
| 文字 | 输入问题，Enter 发送，Shift + Enter 换行 | 首次发送时自动连接，不请求麦克风权限 |
| 图文 | 点击“添加图片”、拖入或在输入框粘贴图片，再输入问题 | 点击发送箭头。只有图片时附上默认描述请求 |
| 语音 | 点击“语音对话”，授权麦克风 | 模型根据停顿断句。播报期间可以直接插话，也可手动静音或结束 |
| 图片和语音 | 添加图片，留空文字，点击“配图说话” | 授权成功后先把图片送到模型，等提示就绪再说出问题。模型收到语音后回答一次 |

每次最多 3 张 JPEG、PNG 或 WebP。单张原图不得超过 12 MiB 或 6400 万像素。浏览器在本机重新编码为 JPEG，最长边不超过 1536 像素，透明处铺白底。当前客户端按整条连接最多 8 张、合计 4 MiB 数据 URL 限制图片，占满后请新建对话。原文件名不随图片发往模型。

侧栏可以在本页面内搜索对话、切换草稿和预览已发图片。切换会结束旧连接。返回会话后第一次提交时，客户端从最近消息向前取最多 12 条、合计不超过 12000 个文字字符，在图片额度允许时恢复相关图片。语音只恢复已有字幕，不重发旧录音。重载页面会丢失消息和草稿，可在右上角菜单导出文字。

使用耳机试讲，在助手说话时提一个新问题。如果浏览器暂停音频，点击“恢复声音”。拒绝麦克风授权时仍可输入文字。

- `/healthz` 返回代理是否运行及是否有活动连接。建立模型会话、生成语音和设备发声需要分别检查。
- 实时代理仅供单用户本机使用。新连接会替换旧连接，使用单个 Uvicorn 工作进程。
- 代理不保存录音。麦克风音频和主动发送的文字会传给配置的模型服务。标有“本机转写”的字幕可能有误，点击“改字重问”只会填入空白输入框，核对后手动发送。
- 展开“通话诊断”查看本次会话最近 36 条事件。先确认检测到开口并已提交，再看是否收到音频。浏览器收到音频仍不能证明扬声器实际发声。
- 可使用[双轮 Chrome 验收工具](../docs/LIVE_AUDIO.md)检查真实音频信号。其他局限见[已知问题](../docs/STATUS.md)。
