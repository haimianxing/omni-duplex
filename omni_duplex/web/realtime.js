"use strict";

const element = selector => document.querySelector(selector);
const chat = element("#chat");
const statusNode = element("#status");
const resumeButton = element("#resume");
const sampleRate = 24000;
let currentSession;

function renderMessage(message, role, text, partial = false) {
  if (!message) {
    const box = document.createElement("div");
    box.className = "msg " + role;
    const label = document.createElement("div");
    label.className = "role";
    label.textContent = { user: "你", assistant: "助手", system: "系统" }[role];
    const body = document.createElement("div");
    body.className = "body";
    box.append(label, body);
    chat.appendChild(box);
    message = { box, body, label };
  }
  message.body.textContent = text;
  message.box.classList.toggle("partial", partial);
  chat.scrollTop = chat.scrollHeight;
  return message;
}

function notify(text) {
  renderMessage(null, "system", text);
}

function encodeFrame(samples, inputRate) {
  const count = Math.round(samples.length * sampleRate / inputRate);
  const bytes = new Uint8Array(count * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    const index = Math.min(samples.length - 1, Math.floor(i * inputRate / sampleRate));
    const value = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(i * 2, value * (value < 0 ? 32768 : 32767), true);
  }
  return {
    type: "input_audio_buffer.append",
    audio: btoa(String.fromCharCode(...bytes)),
    input_audio_format: "pcm16",
    sample_rate_hz: sampleRate,
    duration_ms: count * 1000 / sampleRate,
  };
}

class Playback {
  sources = new Map();
  nextStart = 0;
  echoUntil = 0;
  utterance = null;

  constructor(send) {
    this.send = send;
    // 音频解锁必须发生在点击回调内，早于 WebSocket 握手和麦克风授权。
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) {
      this.context = new AudioContextClass();
      this.context.onstatechange = () => this.showResumeButton();
      this.resume();
    }
  }

  showResumeButton() {
    resumeButton.hidden = !this.context || this.context.state === "running" ||
      this.context.state === "closed";
  }

  resume() {
    if (!this.context || this.context.state === "closed") return;
    this.showResumeButton();
    if (this.context.state !== "running") {
      this.context.resume().catch(() => this.showResumeButton());
    }
  }

  get busy() {
    return this.sources.size > 0 || Boolean(this.utterance) ||
      (this.context && this.context.currentTime < this.echoUntil);
  }

  configure(session) {
    if (session?.playback_commit_policy) {
      this.ackEnabled = session.playback_commit_policy === "ack_only";
    }
    if (session?.capabilities) {
      this.canTruncate = session.capabilities.supports_audio_truncate === true;
    }
  }

  acknowledge(response, seconds, truncate = false) {
    if (!this.ackEnabled) return;
    const ms = Math.round(seconds * 1000);
    if (!truncate && ms <= (response.ackMs || 0)) return;
    response.ackMs = ms;
    this.send({
      type: "playback.ack", response_id: response.id, played_ms: ms, committed_ms: ms,
      ...(truncate && this.canTruncate ? { truncate: true } : {}),
    });
  }

  reportPlayed(interrupted) {
    // 只计入音频时钟已走过的部分。排队等待和两个分片间的空隙都不计时。
    const positions = new Map();
    for (const { response, when, offset, duration } of this.sources.values()) {
      const elapsed = this.context.currentTime - when;
      if (!positions.has(response)) positions.set(response, offset);
      if (elapsed > 0) positions.set(response, offset + Math.min(elapsed, duration));
    }
    for (const [response, seconds] of positions) this.acknowledge(response, seconds, interrupted);
  }

  scheduleReport() {
    if (!this.ackEnabled || this.timer || !this.sources.size) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.reportPlayed(false);
      this.scheduleReport();
    }, 250);
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.ackEnabled) this.reportPlayed(true);
    for (const source of this.sources.keys()) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    this.nextStart = 0;
    this.echoUntil = 0;
    if (this.utterance) {
      this.utterance = null;
      window.speechSynthesis.cancel();
    }
  }

  queuePCM(encoded, rate, response) {
    const context = this.context;
    if (!context || !encoded) return false;
    this.resume();
    const raw = atob(encoded);
    if (!raw.length || raw.length % 2) return false;
    const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
    const pcm = new DataView(bytes.buffer);
    const buffer = context.createBuffer(1, bytes.length / 2, rate || sampleRate);
    const samples = buffer.getChannelData(0);
    let nonzero = false;
    for (let i = 0; i < samples.length; i++) {
      samples[i] = pcm.getInt16(i * 2, true) / 32768;
      if (samples[i] !== 0) nonzero = true;
    }
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const offset = response.queuedSeconds || 0;
    response.queuedSeconds = offset + buffer.duration;
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
      this.acknowledge(response, offset + buffer.duration);
      if (!this.sources.size) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    };
    const when = Math.max(context.currentTime + 0.03, this.nextStart);
    source.start(when);
    this.sources.set(source, { response, when, offset, duration: buffer.duration });
    this.scheduleReport();
    this.nextStart = when + buffer.duration;
    this.echoUntil = this.nextStart + 0.18;
    return nonzero;
  }

  speak(text) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
      notify("这条回复只有文字，当前浏览器未提供系统朗读。");
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = /[\u3400-\u9fff]/u.test(text) ? "zh-CN" : "en-US";
    this.utterance = utterance;
    utterance.onend = utterance.onerror = event => {
      if (this.utterance !== utterance) return;
      this.utterance = null;
      if (event.error) notify("系统朗读失败，请检查浏览器的声音权限。");
    };
    window.speechSynthesis.speak(utterance);
  }
}

class VoiceTurns {
  byId = new Map();
  stopped = [];
  active = null;
  latest = null;

  start(id) {
    const known = id && this.byId.get(id);
    if (known || (this.active && (!id || !this.active.id))) {
      if (!known && id) this.bind(this.active, id);
      return false;
    }
    if (this.active) this.finish(this.active.id, true);
    const turn = { message: renderMessage(null, "user", "语音消息", true) };
    this.active = this.latest = turn;
    this.bind(turn, id);
    return true;
  }

  bind(turn, id) {
    if (!id) return;
    turn.id = id;
    this.byId.set(id, turn);
  }

  finish(id, committed) {
    // 有的上游直到 committed 才给最终 item_id，保留早期和最终 ID 的映射。
    // speech_stopped 后下一轮可能已开始，迟到的提交先与已停止的轮次匹配。
    let turn = this.byId.get(id) || (committed && this.stopped[0]) || this.active;
    if (!turn) {
      if (!committed || (!id && this.latest?.committed)) return;
      this.start(id);
      turn = this.active;
    }
    this.bind(turn, id);
    if (turn.committed) return;
    turn.message.box.classList.remove("partial");
    if (turn === this.active) this.active = null;
    if (committed) {
      turn.committed = true;
      this.stopped = this.stopped.filter(entry => entry !== turn);
    } else if (!this.stopped.includes(turn)) {
      this.stopped.push(turn);
    }
  }

  transcribe(event) {
    const id = event.item_id;
    let turn = this.byId.get(id);
    if (!turn && this.stopped[0] && (!id || !this.stopped[0].id)) turn = this.stopped[0];
    if (!turn && this.active && (!id || !this.active.id)) turn = this.active;
    if (!turn && !id) turn = this.latest;
    if (!turn) {
      const message = renderMessage(null, "user", "语音消息");
      turn = { message };
      this.latest = turn;
    }
    this.bind(turn, id);
    const text = (event.transcript || event.text || "").trim();
    if (turn.native || (!text && turn.hasText)) return;
    turn.hasText = Boolean(text);
    turn.native = Boolean(text) && event.source !== "local";
    turn.message.label.textContent = text && event.source === "local" ? "你 · 本机转写" : "你";
    renderMessage(turn.message, "user", text || "语音消息（未能转写）");
  }
}

class RealtimeSession {
  turns = new VoiceTurns();
  seen = new Set();
  completed = new Set();
  audioOnlyRows = new Map();
  active = null;
  previousFrame = null;

  start() {
    this.playback = new Playback(event => this.send(event));
    const protocol = location.protocol === "https:" ? "wss://" : "ws://";
    this.socket = new WebSocket(protocol + location.host + "/ws");
    this.socket.onopen = () => this.connect();
    this.socket.onmessage = event => {
      if (currentSession !== this) return;
      try {
        this.receive(JSON.parse(event.data));
      } catch (error) {
        notify("处理实时消息失败，请检查音频格式或服务连接。");
        console.error(error);
      }
    };
    this.socket.onclose = () => this.close("连接已断开，请重新开始对话。");
  }

  send(event) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(event));
  }

  async connect() {
    if (currentSession !== this) return;
    element("#send").disabled = false;
    this.send({
      type: "session.update",
      session: {
        model: "Qwen3-Omni-30B",
        // 当前上游可能把整段 PCM 一次发回，长回答会触发待播放输出上限。
        instructions: "你是中文语音助手。默认用简体中文直接作答，每次只说一到两句，控制在四十字内。长故事也只先讲一小段，等用户要求再继续。用户打断时只回答最新问题。",
        max_response_output_tokens: 80,
        modalities: ["audio", "text"],
        audio: {
          input: {
            format: { type: "audio/pcm", rate: sampleRate },
            turn_detection: {
              type: "server_vad", threshold: 0.5, prefix_padding_ms: 300,
              silence_duration_ms: 800, create_response: true, interrupt_response: true,
            },
          },
          output: { format: { type: "audio/pcm", rate: sampleRate } },
        },
        overlap_policy: "barge_in_on_speech",
      },
    });
    statusNode.textContent = "连接成功，等待麦克风授权";
    try {
      const context = this.playback.context;
      if (!context) throw new Error("Web Audio unavailable");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (currentSession !== this) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      this.stream = stream;
      this.input = context.createMediaStreamSource(stream);
      this.processor = context.createScriptProcessor(2048, 1, 1);
      this.processor.onaudioprocess = event => this.capture(event.inputBuffer.getChannelData(0));
      this.sink = context.createGain();
      this.sink.gain.value = 0;
      this.input.connect(this.processor);
      this.processor.connect(this.sink);
      this.sink.connect(context.destination);
      statusNode.textContent = "正在听";
    } catch {
      if (currentSession !== this) return;
      this.stream?.getTracks().forEach(track => track.stop());
      statusNode.textContent = "麦克风不可用，可以发送文字";
    }
  }

  close(message = "已结束") {
    if (currentSession !== this) return;
    currentSession = null;
    this.send({ type: "session.close" });
    this.socket?.close();
    this.stream?.getTracks().forEach(track => track.stop());
    if (this.processor) this.processor.onaudioprocess = null;
    this.input?.disconnect();
    this.processor?.disconnect();
    this.sink?.disconnect();
    this.playback?.stop();
    if (this.playback?.context) {
      this.playback.context.onstatechange = null;
      this.playback.context.close();
    }
    this.turns.active?.message.box.classList.remove("partial");
    this.active?.message?.box.classList.remove("partial");
    element("#meter").style.width = "0";
    element("#start").disabled = false;
    element("#stop").disabled = true;
    element("#send").disabled = true;
    resumeButton.hidden = true;
    statusNode.textContent = message;
  }

  capture(samples) {
    if (currentSession !== this) return;
    let power = 0;
    for (const sample of samples) power += sample * sample;
    const rms = Math.sqrt(power / samples.length);
    element("#meter").style.width = Math.min(100, rms * 500) + "%";
    const inputRate = this.playback.context.sampleRate;
    if (this.playback.busy) {
      // 连续两帧确认，保留开口第一帧，避免瞬时碰撞声截断回答。
      if (rms < 0.035) {
        this.previousFrame = null;
        return;
      }
      if (!this.previousFrame) {
        this.previousFrame = encodeFrame(samples, inputRate);
        return;
      }
      const first = this.previousFrame;
      this.interrupt();
      this.send(first);
    }
    this.previousFrame = null;
    this.send(encodeFrame(samples, inputRate));
  }

  interrupt(fromServerVAD = false) {
    this.previousFrame = null;
    const response = this.active;
    const wasPlaying = this.playback.busy;
    this.playback.stop();
    if (!response && !wasPlaying) return;
    // response.done 可能早于本地播放完成。已结束的响应只需停止本地节点。
    if (response) {
      this.finishResponse(true);
      // 上游 VAD 已负责取消时不重复发指令。手动取消也只发一种事件，
      // 先 clear 再 cancel 会让第二条命令找不到已失效的响应。
      if (!fromServerVAD || !this.serverInterrupts) {
        this.send({ type: "response.cancel", response_id: response.id });
      }
    }
    statusNode.textContent = "已打断，正在听";
  }

  submit() {
    const input = element("#text");
    const text = input.value.trim();
    if (!text || this.socket.readyState !== WebSocket.OPEN) return;
    this.playback.resume();
    this.interrupt();
    if (this.turns.active) this.turns.finish(this.turns.active.id, true);
    this.send({ type: "input_audio_buffer.clear" });
    renderMessage(null, "user", text);
    this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
    });
    this.send({ type: "response.create" });
    input.value = "";
    statusNode.textContent = "正在处理…";
  }

  receive(event) {
    if (event.event_id) {
      if (this.seen.has(event.event_id)) return;
      this.seen.add(event.event_id);
      if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value);
    }
    // 音频可能先于字幕结束。补写原行，不能让旧字幕重新播放或覆盖新回答。
    const row = this.audioOnlyRows.get(event.response_id);
    if (row && ["proxy.assistant_transcript", "response.output_audio_transcript.done",
                "response.audio_transcript.done", "response.output_text.done", "response.text.done"].includes(event.type)) {
      const text = (event.transcript || event.text || "").trim();
      if (!text) return;
      const local = event.type === "proxy.assistant_transcript";
      if (!local) this.audioOnlyRows.delete(event.response_id);
      row.label.textContent = local ? "助手 · 本机转写" : "助手";
      renderMessage(row, "assistant", text);
      return;
    }
    switch (event.type) {
      case "session.created":
        this.playback.configure(event.session);
        notify("实时会话已建立");
        break;
      case "session.updated": {
        this.playback.configure(event.session);
        const vad = event.session?.audio?.input?.turn_detection ?? event.session?.turn_detection;
        this.serverInterrupts = vad?.interrupt_response === true;
        break;
      }
      case "input_audio_buffer.speech_started":
        if (this.turns.start(event.item_id)) {
          this.interrupt(true);
          statusNode.textContent = "正在听";
        }
        break;
      case "input_audio_buffer.speech_stopped":
      case "input_audio_buffer.committed":
        this.turns.finish(event.item_id, event.type === "input_audio_buffer.committed");
        statusNode.textContent = "正在处理…";
        break;
      case "conversation.item.input_audio_transcription.completed":
      case "conversation.item.input_audio_transcription.failed":
        this.turns.transcribe(event);
        break;
      case "error":
      case "proxy_error": {
        const reason = event.error?.message || event.message || "连接异常";
        // 迟到的取消错误无法说明当前新响应的状态。
        if (!/Response is not active/i.test(reason)) notify("错误：" + reason);
        break;
      }
      default:
        if (event.type.startsWith("response.")) this.receiveResponse(event);
    }
  }

  receiveResponse(event) {
    const id = event.response_id || event.response?.id || this.active?.id;
    if (!id || this.completed.has(id)) return;
    if (event.type === "response.created") {
      if (this.active?.id === id) return;
      if (this.active) this.finishResponse(true);
      this.active = { id, audioText: "", text: "", hasAudio: false };
      return;
    }
    const response = this.active;
    if (!response || response.id !== id) return;
    switch (event.type) {
      case "response.output_audio.delta":
      case "response.audio.delta":
        if (this.playback.queuePCM(event.delta, event.sample_rate_hz, response)) response.hasAudio = true;
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        response.audioText += event.delta || "";
        break;
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done":
        response.audioText = event.transcript || event.text || response.audioText;
        break;
      case "response.output_text.delta":
      case "response.text.delta":
        response.text += event.delta || "";
        break;
      case "response.output_text.done":
      case "response.text.done":
        response.text = event.text || response.text;
        break;
      case "response.cancelled":
      case "response.canceled":
      case "response.done": {
        const status = event.response?.status || event.status || "completed";
        const cancelled = event.type !== "response.done" || status !== "completed";
        if (cancelled) this.playback.stop();
        if (status === "failed") notify(event.response?.status_details?.error?.message || "回答生成失败");
        if (!cancelled && !response.audioText && !response.text) {
          const parts = (event.response?.output || []).flatMap(item => item.content || []);
          response.text = parts.map(part => part.transcript || part.text || "").join("");
        }
        this.finishResponse(cancelled);
        statusNode.textContent = "可以继续说话";
        return;
      }
      default:
        return;
    }
    const text = response.audioText || response.text;
    if (text.trim() && response.message?.body.textContent !== text) {
      response.message = renderMessage(response.message, "assistant", text, true);
    }
  }

  finishResponse(cancelled) {
    const response = this.active;
    this.active = null;
    this.completed.add(response.id);
    const text = (response.audioText || response.text).trim();
    if (text || (!cancelled && response.hasAudio)) {
      const row = renderMessage(response.message, "assistant", text || "语音回复");
      if (!text) {
        this.audioOnlyRows.set(response.id, row);
        if (this.audioOnlyRows.size > 32) this.audioOnlyRows.delete(this.audioOnlyRows.keys().next().value);
      }
    }
    // 只在完整响应结束且整轮没有可用 PCM 时朗读一次。
    if (!cancelled && !response.hasAudio && text) this.playback.speak(text);
  }
}

element("#start").onclick = () => {
  if (currentSession) return;
  currentSession = new RealtimeSession();
  element("#start").disabled = true;
  element("#stop").disabled = false;
  statusNode.textContent = "连接中…";
  try {
    currentSession.start();
  } catch {
    currentSession.close("无法启动语音，请检查浏览器权限后重试。");
  }
};
element("#stop").onclick = () => currentSession?.close();
element("#send").onclick = () => currentSession?.submit();
element("#text").onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing) currentSession?.submit();
};
resumeButton.onclick = () => currentSession?.playback.resume();
window.addEventListener("pagehide", () => currentSession?.close());
window.addEventListener("beforeunload", () => currentSession?.close());
