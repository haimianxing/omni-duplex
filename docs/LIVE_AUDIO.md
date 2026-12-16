# Chrome 双轮语音与打断验收

启动[本机实时代理](../omni_duplex/RUN_REALTIME_PROXY.md)，并准备两段单声道中文 WAV，每段最多 16 MiB。优先选用开头没有长静音、音量清晰的录音。第一段请助手讲一段较长的故事，第二段中途改问一个容易回答的短问题。这样第一轮还有足够的剩余音频可供打断。

**请在单槽位服务空闲时运行。** 新连接会替换原有连接。工具会在启动 Chrome 前和点击开始前检查 `/healthz`，发现 `active_session` 为真时退出。检查到连接之间仍有短暂窗口，请避免其他客户端同时发起对话。两段音频会按页面的正常流程通过本机代理送到已配置的上游服务。

使用 Node.js 20+、系统 Chrome 和可选依赖 Playwright。在仓库根目录运行以下命令，可将 Playwright 安装在仓库外。

```bash
npm install --prefix "$HOME/.local/share/omni-browser" playwright
export NODE_PATH="$HOME/.local/share/omni-browser/node_modules"
node scripts/check_live_audio.cjs first.wav second.wav
```

要联合验证图片和语音，第一段可说“请先说出图片里图形的颜色和形状，然后围绕它讲一个有趣的童话故事”。第二段仍用打断提问。执行 `node scripts/check_live_audio.cjs --with-image image-story.wav second.wav`。工具生成白底蓝色圆形测试图，通过页面上传并点击“配图说话”，要求首轮显示图片且答案同时提到蓝色和圆形，再执行双轮音频检查。此模式会把合成图送到配置的模型服务。

`OMNI_CHECK_URL` 默认是 `http://127.0.0.1:8765`，仅接受 `127.0.0.1`、`localhost` 或 `[::1]` 的 HTTP(S) 根地址。可通过 `OMNI_CHROME_PATH` 指定本机 Chrome 或 Chromium 可执行文件。若当前上游与代理都未提供语音转写，附加 `--allow-missing-captions` 可单独验收语音链路，结果仍会报告实际字幕数量。

工具使用无头静音浏览器，把 WAV 注入模拟麦克风，经过真实页面的采集、WebSocket 通信和 Web Audio 渲染。第一轮有可测信号与助手文字后，等待约 250 毫秒再注入第二段。脚本仅输出 JSON 统计，不保存音频、聊天原文、截图或原始事件。

| 字段 | 通过条件或含义 |
| --- | --- |
| `users`、`assistants`、`responses`、`textReplies` | 均为 2，助手气泡有实际文字 |
| `peaks` | 按响应分别测量两轮直连音频输出的峰值，每轮均大于 0.01 |
| `cut` | 第二段开始后确实调用停止，旧音频当时还有超过 100 ms 排队时长，停止 120 ms 后至少采样 10 次且旧信号峰值低于 0.001 |
| `stopDelayMs` | 从注入第二段到调用停止的时间，包含录音开头的静音 |
| `queuedAtStopMs`、`oldTailPeak` | 截断时队列剩余时长和截断后旧响应的信号峰值 |
| `captions`、`captionEvents` | 前者统计真实用户字幕气泡，默认要求 2 条。用户和助手正文均需标有 `data-has-text="true"`，转写中、缺失或取消提示不计入。后者统计收到的非空转写事件 |
| `errors`、`browserErrors` | 上游及代理错误、连接意外关闭、浏览器脚本错误均须为 0 |

退出码 0 表示上述检查通过，退出码 1 表示检查失败。若第一条回答太短，可能在第二段语音到达前自然结束，届时 `cut` 会为假。物理麦克风回声、扬声器响度、字幕准确率和回答内容需另外实测。
