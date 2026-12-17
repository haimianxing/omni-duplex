# Qwen3-Omni Duplex 部署基线

2026-12-16 联调复用了已有的 EAS 语音服务。启动的是原有部署版本，没有重建权重、修改实例规格或变更其他模型的伸缩策略。下文只保留与复现有关的参数，不包含账号、集群资源 ID、NAS 地址或访问凭据。

## 运行环境

- 一份模型副本，两张 H20。模型为 `Qwen3-Omni-30B-A3B-Instruct`，以只读方式挂在容器的 `/mnt/data`。
- 已有镜像标记为 `v0.32.0-vad`，包含 vLLM-Omni、服务端 VAD 和相应三阶段配置。此标签只描述本次镜像，不能据此推断其他镜像有同样的实时接口。
- 下面的基础配置位置对应本次容器中的 Python 3.12。换镜像时先核对文件位置、模型代码来源和参数兼容性。仅对自己信任的模型目录启用 `--trust-remote-code`。

## 配置与启动

将以下内容保存为容器内的 `/tmp/qwen3_omni_duplex.yaml`。

```yaml
base_config: /usr/local/lib/python3.12/dist-packages/vllm_omni/deploy/qwen3_omni_moe.yaml
session_mode: duplex
stages:
  - stage_id: 0
    limit_mm_per_prompt:
      audio: 4
      image: 8
```

服务进程使用以下参数。端口 8000 由 EAS 入口转发，浏览器只访问本机代理。容器以外仍需鉴权和访问控制。

```bash
export VLLM_EXECUTE_MODEL_TIMEOUT_SECONDS=1800
vllm serve /mnt/data --omni --no-async-chunk \
  --deploy-config /tmp/qwen3_omni_duplex.yaml \
  --stage-init-timeout 1800 --init-timeout 1800 \
  --host 0.0.0.0 --port 8000 \
  --served-model-name Qwen3-Omni-30B \
  --trust-remote-code --max-model-len 32768
```

## 如何判断服务可以使用

1. 启动日志经过加载权重、图编译和预热，三个阶段均完成初始化。等到 EAS 报告 `Running` 且实际运行实例数为 1。
2. 通过[本机启动器](../omni_duplex/RUN_REALTIME_PROXY.md)接入。观察 `session.updated` 确认 `server_vad` 和 `barge_in_on_speech` 已生效。建立连接时的第一条默认配置可能仍是 `listen_only`。
3. 使用[Chrome 联调工具](LIVE_AUDIO.md)验证两轮回答确实进入音频播放链路，并且旧回答在新问题开始后停止。
4. 验收音频分块时，单独记录每轮 `response.output_audio.delta` 的数量和首包时间。当前配置关闭了异步分块，本次观察到每轮只有一个完整音频包。可在独立验证环境比较开启异步分块后的结果，避免直接改变现有服务的运行参数。

协议细节可查阅 [vLLM-Omni Realtime Duplex API](https://github.com/vllm-project/vllm-omni/blob/main/docs/serving/realtime_duplex_api.md)。不同版本的能力声明和字段可能有差异，以所部署服务的协商结果和实际事件为准。

## 隔离验证真正的音频分段

本次试验使用与现役服务相同的 `v0.32.0-vad` 镜像与双 H20 规格，在隔离实例的覆盖 YAML 中加入 `async_chunk: true`，并移除启动参数 `--no-async-chunk`。保留 `session_mode: duplex` 和已联调的模型名。实例就绪后，观察浏览器或 Realtime WebSocket 实际收到的 `response.output_audio.delta` 或 `response.audio.delta`，并核对第一段 PCM 是否早于 `response.done`。客户端对整段音频的内部切块不计入此指标。

先将模型地址与鉴权写入本机 `.env.local`，然后在项目根目录运行。

```bash
PYTHONPATH=. uv run --locked --env-file .env.local python \
  docs/benchmarks/duplex-2026-12-17/probe_chunks.py --output chunks.json
```

验证中 4 个直接 WebSocket 回答各有 11–12 条 PCM 增量，浏览器 4 个语音回答各有 2–10 条增量。浏览器探路还遇到一次 `response_not_active`，与生成结束和取消同一时刻到达有关。现役部署保留原设置。完整记录见[分段复测](benchmarks/duplex-2026-12-17/FOLLOWUP.md#隔离实例的真实分段验证)。
