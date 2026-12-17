# OmniDuplex 与官方 Web UI 的中文同后端对照

测试日期为 2026-12-17（北京时间）。后端是同一台 Qwen3-Omni-30B-A3B-Instruct，部署版本 12，1 个双 H20 实例。两套页面在同一台 Mac 上用同一版 Chrome 159.0.8154.59 独立运行。每次只占用一个上游会话，并交替安排每组的客户端顺序。在两套 UI 之间均等待正常关闭，以便释放上游连接。

- OmniDuplex 使用本机代理、Web Audio 采播及可选本机 SenseVoice，提交基线 `24e9598`，另有本机演示素材更新。官方客户端使用固定在 [`c4f4058`](https://github.com/vllm-project/vllm-omni/tree/c4f4058c03c541e49a485a8b88cb4bef43cb73c6/examples/online_serving/realtime_web) 的 `qwen3-turn` / Server VAD 模式，保持原页面采播和字幕行为。
- 统一模型名、中文提示词、音频与文字输出、输出长度上限 80、服务端 VAD 阈值 0.5、句首补偿 300 ms、句末静音判定 800 ms。两边的音频采集、上行节奏、客户端打断策略、播放缓冲和字幕兜底保留各自实现。
- 两张固定模拟图分别为结账发布监控和订单拓扑。用相同的 Realtime 事件在会话中放入原图字节和文字问题，等它完成首轮。官方页面的该配置没有文字输入和静态附件入口，因此此步骤比较共享模型入口和后续交互，无法衡量官方页面的上传体验。
- 然后注入一段普通中文语音。助手播报时先插入一类无需打断的对照刺激，再注入明确的新问题。静音、敲击脉冲、背景噪音、单字附和四种刺激分别配两张图。音频由合成语音和确定性的信号生成，无真实人员录音。素材及哈希见 [fixtures](fixtures/) 和 [fixtures-sha256.txt](fixtures-sha256.txt)。
- 两套 UI 共用相同的模拟麦克风和播放器输出采样逻辑。测试在静音的无头浏览器完成，采样点在浏览器音频图。扬声器、麦克风回授、环境噪音和弱网条件需要额外实验。

## 指标

| 指标 | 定义 |
| --- | --- |
| 语音首包 | 输入 WAV 末尾到浏览器收到对应回答的第一个非空音频事件。按提交事件和响应 ID 关联。 |
| 首次播放 | 输入 WAV 末尾到播放器输出第一次超过 0.012 的样本峰值。采样间隔约 8 ms。 |
| 停播 | 明确插话 WAV 开始到旧播放实际进入持续至少 120 ms 的静默。另记录浏览器发出停止或清空命令的时刻。 |
| 误打断 | 在有旧音频正在播放且预计有足够音频余量的情况下，非打断刺激触发停止或清空。误打断后的真正插话不再具备停播延迟的测量条件。 |
| 字幕错轮 | 两个预期用户轮次按原始顺序分别显示对应字幕。计算错轮时仅以可见且可归属的字幕为分母，同时公布预期轮数、缺失、重复和合并计数。本实验未统计字错率。附和如果触发 VAD 并与下一句共用一个 item，会另计为轮次提前开始。 |
| 字幕固定事件回放 | 两个界面离线接收同一套事件。按可见字幕序列与预期序列是否相同判定一个场景通过与否。人工构造的错序和重复事件结果与真实后端采样分开。 |

P50 用中位数，P95 用最近秩。样本少时 P95 接近本组最大值。报告有结果的样本数，另外列出失效轮次和极端值。图文轮后如果正常播报尚未完成就注入语音，按两边同组重新测试，避免把正常开口算成插话。筛选脚本按首个播出时间和 24 kHz 单声道 PCM 样本长度估算尾部，容许 150 ms 的首音与采样偏差。补跑脚本同时要求首音加可解码 PCM 时长已过去、终态收到且音频图已静默，避免把句中停顿当成播完。

## 复跑

在同一台机器运行 OmniDuplex 实时代理（端口 8765）。准备上面固定提交的 vLLM-Omni 源码。试验只运行官方 Web UI，不需要在本机安装推理引擎或模型权重。配置 `OMNI_UPSTREAM_WS` 和 `OMNI_SERVICE_TOKEN`，与 OmniDuplex 使用同一地址和模型。也可通过脚本的 `--eas-service` 和 `--profile` 参数从已有的阿里云 CLI 配置读取。

下列命令在 OmniDuplex 根目录运行。Chrome 和 Playwright 安装在本机，`NODE_PATH` 指向 Playwright 所在的 `node_modules`。用 `OMNI_CHROME_PATH` 选择要复现的 Chrome。

```bash
export PYTHONPATH=.
export OMNI_BENCH_DIR="$PWD/docs/benchmarks/duplex-2026-12-17"
uv run --locked --env-file .env.local python "$OMNI_BENCH_DIR/serve_official.py" /absolute/path/to/vllm-omni
```

在另一终端运行下列命令。正式跑批占用串行上游会话，请确保服务空闲。当前 OmniDuplex 若要复现本机字幕，需安装 `asr` 可选依赖并配置 SenseVoice。也可以用 `OMNI_BENCH_PAIRS=1,3` 单独复跑指定组。

```bash
export OMNI_BENCH_DIR="$PWD/docs/benchmarks/duplex-2026-12-17"
node "$OMNI_BENCH_DIR/benchmark.cjs" rerun-raw.jsonl
python3 "$OMNI_BENCH_DIR/score.py" "$OMNI_BENCH_DIR/rerun-raw.jsonl" "$OMNI_BENCH_DIR/fixtures" "$OMNI_BENCH_DIR/rerun-score"
node "$OMNI_BENCH_DIR/caption-replay.cjs"
```

如需复合首次运行和配对补测，执行 `python3 select_runs.py 初次数据.jsonl 补测数据.jsonl 入选数据.jsonl`，再对入选数据运行评分脚本。建议为每次重跑选一个新的数据文件名。

真实跑批与离线回放的输入都是合成素材。真实跑批记录浏览器时钟、协议事件种类、字幕和输出能量摘要。凭据由各自代理服务端读取。
