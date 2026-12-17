"use strict";

const element = selector => document.querySelector(selector);
const chat = element("#chat");
const statusNode = element("#status");
const resumeButton = element("#resume");
const sampleRate = 24000;
let currentSession;
const syncUI = () => window.OmniUI?.sync?.();
const imageParts = images => images.map(({ url }) => ({ type: "input_image", image_url: url }));
const imageSize = images => images.reduce((n, image) => n + image.url.length, 0);
const maxImages = 8;
const maxImageBytes = 4 * 1024 ** 2;

function readDraft() {
  return {text: element("#text").value, images: [...(window.OmniUI?.files?.images || [])]};
}

// 图片可被移除后重新添加。即使压缩内容相同，也应当视为新草稿。
function sameImages(images, files) {
  const current = files?.images || [];
  return !files?.busy && current.length === images.length && current.every((image, i) => image === images[i]);
}

function renderMessage(message, role, text, partial = false, hasText = true) {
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
  message.text = text;
  message.role = role;
  message.partial = partial;
  message.hasText = hasText;
  message.body.textContent = text;
  message.body.dataset.hasText = String(hasText);
  message.box.classList.toggle("partial", partial);
  window.OmniUI?.message?.(message);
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

class PlaybackSpeechGate {
  constructor(owner) {
    this.owner = owner;
    this.floor = 0.004;
    this.reset();
  }

  reset() {
    this.frames = [];
    this.speechMs = 0;
    this.voicedMs = 0;
    this.unvoicedMs = 0;
    this.quietMs = 0;
    this.loudestVoice = 0;
    this.energy = 0;
    this.energySquared = 0;
    this.energyWindows = 0;
  }

  capture(samples, inputRate) {
    // 用约 10 ms 的窗口区分持续擦音、元音和瞬时敲击。局部特征只负责是否开闸，
    // 不是关键词识别。未确认的短音全程留在本机，避免触发上游 VAD。
    const windows = Math.max(1, Math.round(samples.length / (inputRate * 0.01)));
    const step = Math.max(1, Math.round(inputRate / 24000));
    for (let n = 0; n < windows; n++) {
      const start = Math.round(n * samples.length / windows);
      const end = Math.round((n + 1) * samples.length / windows);
      const ms = (end - start) * 1000 / inputRate;
      let power = 0;
      let change = 0;
      let audible = 0;
      for (let i = start; i < end; i++) {
        const x = samples[i];
        power += x * x;
        if (Math.abs(x) > Math.max(0.004, this.floor)) audible++;
        if (i >= start + step) change += (x - samples[i - step]) ** 2;
      }
      const rms = Math.sqrt(power / (end - start));
      const roughness = Math.sqrt(change / Math.max(power, 1e-9));
      const speech = rms >= Math.max(0.007, this.floor * 2.1) && audible >= (end - start) * 0.16;
      if (!speech) {
        this.quietMs += ms;
        if (this.quietMs > 62) this.reset();
        else if (this.frames.length) this.frames.push(samples.slice(start, end));
        if (!this.speechMs) this.floor = Math.min(0.018, this.floor * 0.95 + rms * 0.05);
        continue;
      }

      this.frames.push(samples.slice(start, end));
      this.speechMs += ms;
      this.quietMs = 0;
      this.energy += rms;
      this.energySquared += rms * rms;
      this.energyWindows++;
      if (roughness < 0.62) {
        this.voicedMs += ms;
        this.loudestVoice = Math.max(this.loudestVoice, rms);
      } else if (roughness > 1.0 && this.voicedMs < 22) {
        this.unvoicedMs += ms;
      }

      // 明显的辅音到元音过渡可以提前放行。单个有声音节及轻声候选走持续确认，
      // 不只看绝对音量。保留候选音频以免用户真正插话时丢失开头。
      const clearOnset = this.unvoicedMs >= 36 && this.voicedMs >= 26
        && this.speechMs >= 82 && this.loudestVoice >= 0.015;
      // 稳态风扇声或低频嗡声也可能有低粗糙度。慢路径还需要自然的能量变化，
      // 用分散程度而非更高的响度门槛，使轻声但持续的发言也能通过。
      const modulated = this.energyWindows * this.energySquared > 1.036 * this.energy ** 2;
      const continuedSpeech = this.speechMs >= 207 && this.voicedMs >= 101 && modulated;
      if (clearOnset || continuedSpeech) {
        const length = this.frames.reduce((sum, frame) => sum + frame.length, 0);
        const ready = new Float32Array(length + samples.length - end);
        let cursor = 0;
        for (const frame of this.frames) {
          ready.set(frame, cursor);
          cursor += frame.length;
        }
        ready.set(samples.subarray(end), cursor);
        return ready;
      }
      // 稳态背景不能无限占候选队列，也不能跨多个短音累计成一次发言。
      if (this.frames.length > 34) this.reset();
    }
    return null;
  }
}

class Playback {
  sources = new Map();
  nextStart = 0;
  echoUntil = 0;
  utterance = null;

  constructor(send, trace) {
    this.send = send;
    this.trace = trace;
    // 音频解锁必须发生在点击回调内，早于 WebSocket 握手和麦克风授权。
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) {
      this.context = new AudioContextClass();
      this.context.onstatechange = () => {
        this.showResumeButton();
        if (!resumeButton.hidden) {
          this.paused = true;
          this.trace("浏览器播放暂停，请点击恢复声音");
        } else if (this.paused && this.context.state === "running") {
          this.paused = false;
          this.trace("浏览器播放恢复");
        }
      };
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

  stop(interrupted = false) {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.ackEnabled) this.reportPlayed(true);
    for (const [source, { response, when, duration }] of this.sources) {
      // 生成结束后仍可能有数秒声音排队，回声保护期内已播完的回答不标为打断。
      if (interrupted && response.hasAudio && when + duration > this.context.currentTime) {
        setNote(response.message, "播放已打断");
      }
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    this.sources.clear();
    this.nextStart = 0;
    this.echoUntil = 0;
    if (this.utterance) {
      if (interrupted) setNote(this.spokenRow, "播放已打断");
      this.spokenRow = null;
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
    let audible = false;
    for (let i = 0; i < samples.length; i++) {
      const value = pcm.getInt16(i * 2, true);
      samples[i] = value / 32768;
      // 与本机字幕的静音判断一致。静音分片仍参与时间轴，不能压缩句中停顿。
      if (Math.abs(value) > 48) audible = true;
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
        if (response.hasAudio) this.trace("浏览器播放完毕（当前队列）");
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
    return audible;
  }

  speak(text, row) {
    if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
      notify("这条回复只有文字，当前浏览器未提供系统朗读。");
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = /[\u3400-\u9fff]/u.test(text) ? "zh-CN" : "en-US";
    this.utterance = utterance;
    this.spokenRow = row;
    utterance.onstart = () => {
      if (this.utterance === utterance) this.trace("系统朗读开始");
    };
    utterance.onend = utterance.onerror = event => {
      if (this.utterance !== utterance) return;
      this.utterance = null;
      this.spokenRow = null;
      this.trace(event.error ? "系统朗读失败" : "系统朗读完毕");
      if (event.error) notify("系统朗读失败，请检查浏览器的声音权限。");
    };
    window.speechSynthesis.speak(utterance);
  }
}

// 字幕、模型回答和本地播放分别结束，任一阶段延迟都不应新建一条聊天记录。
function setNote(row, text) {
  if (!row) return;
  if (!row.note && text) {
    row.note = document.createElement("div");
    row.note.className = "turn-note";
    row.box.appendChild(row.note);
  }
  if (row.note) row.note.textContent = text;
}

function awaitCaption(row, role) {
  clearTimeout(row.captionTimer);
  row.captionTimer = setTimeout(() => {
    if (row.captionResolved) return;
    renderMessage(row, role, role === "user" ? "这段语音未能转写" : "语音回复（字幕不可用）", false, false);
  }, 8000);
}

function captionResolved(row) {
  clearTimeout(row.captionTimer);
  row.captionResolved = true;
}

class VoiceTurns {
  byId = new Map();
  early = new Map();
  stopped = [];
  active = null;
  latest = null;

  start(id) {
    const known = id && this.byId.get(id);
    if (known || (this.active && (!id || !this.active.id))) {
      if (!known && id) this.bind(this.active, id);
      return false;
    }
    if (this.active) this.finish(this.active.id, false);
    const turn = { message: renderMessage(this.prepared, "user", "正在听…", true, false) };
    this.prepared = null;
    this.active = this.latest = turn;
    this.bind(turn, id);
    return true;
  }

  bind(turn, id) {
    if (!id) return;
    turn.id = id;
    this.byId.set(id, turn);
    // 服务端可能先发正式 ID 的字幕，再提交含正式 ID 的录音。
    const early = this.early.get(id);
    if (early) {
      this.early.delete(id);
      this.transcribe(early);
    }
  }

  finish(id, committed) {
    let turn = this.byId.get(id) || (committed && this.stopped[0]) || this.active;
    if (!turn) {
      if (!committed || (!id && this.latest?.committed)) return;
      this.start(id);
      turn = this.active;
    }
    this.bind(turn, id);
    if (turn.committed || turn.abandoned) return;
    if (turn === this.active) this.active = null;
    if (!turn.message.captionResolved) {
      renderMessage(turn.message, "user", "语音转写中…", true, false);
      awaitCaption(turn.message, "user");
    }
    if (committed) {
      turn.committed = true;
      this.stopped = this.stopped.filter(entry => entry !== turn);
      const edit = document.createElement("button");
      edit.className = "correct";
      edit.textContent = "改字重问";
      edit.onclick = () => {
        const input = element("#text");
        if (input.value.trim()) {
          statusNode.textContent = "输入框已有草稿，请先确认草稿内容。";
          return;
        }
        input.value = turn.hasText ? turn.message.body.textContent : "";
        syncUI();
        input.focus?.();
        input.select?.();
        statusNode.textContent = "请核对文字，点击发送后才会重新提问。";
      };
      turn.message.box.appendChild(edit);
      return turn.message;
    }
    if (!this.stopped.includes(turn)) this.stopped.push(turn);
  }

  abandon() {
    if (this.prepared) {
      renderMessage(this.prepared, "user", "图片已加入上下文", false, false);
      this.prepared = null;
    }
    for (const turn of [...this.stopped, this.active]) {
      if (!turn || turn.committed) continue;
      turn.abandoned = true;
      captionResolved(turn.message);
      if (turn.hasText) setNote(turn.message, "未提交");
      else renderMessage(turn.message, "user", "已取消未提交的语音", false, false);
    }
    this.active = null;
    this.stopped = [];
  }

  transcribe(event) {
    const id = event.item_id;
    const turn = id ? this.byId.get(id) : (this.stopped[0] || this.active || this.latest);
    if (!turn) {
      if (id) {
        const prior = this.early.get(id);
        if (!prior || prior.source === "local" || !(prior.transcript || prior.text)) this.early.set(id, event);
        if (this.early.size > 32) this.early.delete(this.early.keys().next().value);
      }
      return;
    }
    const text = (event.transcript || event.text || "").trim();
    if (turn.abandoned || turn.native || (!text && turn.hasText)) return;
    turn.hasText = Boolean(text);
    turn.native = Boolean(text) && event.source !== "local";
    captionResolved(turn.message);
    turn.message.label.textContent = text && event.source === "local" ? "你 · 本机转写" : "你";
    renderMessage(turn.message, "user", text || "这段语音未能转写", false, Boolean(text));
  }
}

// 同一回答常同时包含语音字幕和纯文字。分别合并各自的分片，只显示、朗读一份。
function preferredText(audio, text) {
  const transcript = typeof audio === "string" ? audio.trim() : "";
  const written = typeof text === "string" ? text.trim() : "";
  return written.startsWith(transcript) ? written : transcript;
}

function joinChannels(entries) {
  return [0, 1].map(index => entries.map(entry => entry[index]).join(""));
}

function nativeChannels(node) {
  if (!node || typeof node !== "object" || (node.role && node.role !== "assistant")) return ["", ""];
  const parts = node.content ?? node.output;
  if (Array.isArray(parts)) {
    const pair = joinChannels(parts.map(nativeChannels));
    if (preferredText(...pair)) return pair;
  }
  for (const child of [node.part, node.item, node.response]) {
    if (!child) continue;
    const pair = nativeChannels(child);
    if (preferredText(...pair)) return pair;
  }
  return [node.transcript, node.text].map(value => typeof value === "string" ? value : "");
}

function nativeSnapshot(event) {
  return preferredText(...nativeChannels(event));
}

function assistantText(response) {
  return response.snapshot || preferredText(response.audioText, response.text);
}

class RealtimeSession {
  constructor(voice) {
    this.voice = voice;
    // 连接握手期间允许编辑下一条，首发只使用点击时的内容。
    this.initialDraft = readDraft();
    this.history = window.OmniUI?.history?.() || [];
    this.imageCount = 0;
    this.imageBytes = 0;
    this.supportsImages = true;
  }
  turns = new VoiceTurns();
  seen = new Set();
  completed = new Set();
  audioOnlyRows = new Map();
  active = null;
  captureGate = null;
  timeline = [];
  ready = false;

  trace(fact) {
    this.timeline.push(new Date().toTimeString().slice(0, 8) + "  " + fact);
    if (this.timeline.length > 36) this.timeline.shift();
    element("#trace").textContent = this.timeline.join("\n");
    syncUI();
  }

  start() {
    this.playback = new Playback(event => this.send(event), fact => this.trace(fact));
    const protocol = location.protocol === "https:" ? "wss://" : "ws://";
    this.socket = new WebSocket(protocol + location.host + "/ws");
    this.handshake = setTimeout(() => this.close("模型连接超时，请重新开始对话。"), 20000);
    this.socket.onopen = () => this.connect();
    this.socket.onmessage = event => {
      if (currentSession !== this) return;
      try {
        return this.receive(JSON.parse(event.data));
      } catch (error) {
        notify("处理实时消息失败，请检查音频格式或服务连接。");
        console.error(error);
      } finally {
        syncUI();
      }
    };
    this.socket.onclose = () => this.close("连接已断开，请重新开始对话。");
  }

  send(event) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(event));
      return true;
    } catch {
      // 断线恰好发生在状态检查之后时，不消费草稿或把附件标为已发送。
      if (currentSession === this) window.OmniUI?.toast?.("连接异常，消息未发送，请重新连接。");
      return false;
    }
  }

  waitForReply(row) {
    if (!row) return;
    if (this.waiting && this.waiting !== row) this.settle(this.waiting, "本轮未收到回答，已进入下一轮");
    this.waiting = row;
    row.sentAt = Date.now();
    this.trace("已提交问题");
    row.replyTimer = setTimeout(() => {
      if (currentSession !== this || (this.waiting !== row && this.active?.question !== row)) return;
      if (this.active?.hasAudio || this.active?.message) return;
      this.trace("等待回答超过 15 秒");
      if (this.waiting === row && row.manual) {
        this.settle(row, "未收到模型确认，请重新发送");
        // 无 response_id 时无法安全取消。静音聊天下次发送重新建连，通话中保留麦克风。
        if (!this.voice) return this.close("未收到模型确认，下次发送时将重新连接。");
        syncUI();
      }
      setNote(row, "仍未收到回答，可以改字重问");
      if (!this.turns.active) statusNode.textContent = "等待回答超时，可以继续说话";
    }, 15000);
  }

  settle(row, note = "") {
    if (!row) return;
    clearTimeout(row.replyTimer);
    if (this.waiting === row) this.waiting = null;
    setNote(row, note);
  }

  async connect() {
    if (currentSession !== this) return;
    statusNode.textContent = "正在连接模型…";
    this.send({
      type: "session.update",
      session: {
        model: "Qwen3-Omni-30B",
        // 当前上游可能把整段 PCM 一次发回，长回答会触发待播放输出上限。
        instructions: this.voice ? [
          "你是 OmniDuplex 中文语音助手。用简体中文自然直接回答最新问题，通常一两句、四十字以内。长故事分段讲。",
          "结合上文理解追问，用户要求解释时直接说明刚才的内容。听不清、缩写有歧义时先简短确认，不能用笑声或空话代替回答。",
          "本页面支持语音问答、图片理解、文字输入、语音转写（ASR）和播报打断。结合提供的图片回答。语音识别是 ASR，和 ASMR 不同。听不清缩写就问用户指哪一个。",
          "采集时仅向浏览器请求降噪和回声消除，效果取决于设备，不能保证消除噪声。",
          "没有控制设备、调音效、切换模式或执行外部操作的工具，不要声称支持或已执行这些操作。",
        ].join("") : "你是 OmniDuplex 多模态助手。用简体中文回答，结合上下文和用户提供的图片。看不清就说明不确定之处，不要编造细节。文字提问需要时用 Markdown 排版。语音提问用一两句自然口语回答，尽量在四十字内，不读排版符号。不能执行外部操作。",
        max_response_output_tokens: this.voice ? 80 : 1024,
        modalities: this.voice ? ["audio", "text"] : ["text"],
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
  }

  onReady() {
    // /ws 打开只表示本机代理可用，模型确认会话之前不要上传任何录音。
    if (this.ready || currentSession !== this) return;
    this.ready = true;
    clearTimeout(this.handshake);
    element("#send").disabled = false;
    this.trace("模型会话已就绪");
    const draft = this.initialDraft;
    this.initialDraft = null;
    this.restoreHistory(draft.images);
    this.history = null;
    if (!this.voice) return this.submit(draft);
    return this.beginMicrophone(draft);
  }

  restoreHistory(reserved) {
    // 优先给本轮留额度，再从近到远选择历史图片。超限时保留同一条中的文字。
    let count = maxImages - reserved.length;
    let bytes = maxImageBytes - imageSize(reserved);
    const items = this.history.slice();
    for (let i = items.length - 1; i >= 0; i--) {
      const { content } = items[i];
      const images = content.filter(p => p.type === "input_image").map(p => ({url:p.image_url}));
      if (!images.length) continue;
      const size = imageSize(images);
      if (!this.supportsImages || images.length > count || size > bytes) {
        items[i] = {...items[i], content:content.filter(p => p.type !== "input_image")};
      } else {
        count -= images.length;
        bytes -= size;
        this.recordImages(images);
      }
    }
    // 历史可能从助手开始，或因不支持图片丢失整条问题，不回放孤立的回答。
    let hasQuestion = false;
    for (const item of items) {
      if (item.role === "user") hasQuestion = item.content.length > 0;
      if (!item.content.length || (item.role === "assistant" && !hasQuestion)) continue;
      this.send({ type: "conversation.item.create", item });
      if (item.role === "assistant") hasQuestion = false;
    }
  }

  async beginMicrophone(draft) {
    if (this.stream || this.requesting || currentSession !== this) return;
    this.requesting = true;
    statusNode.textContent = "连接成功，等待麦克风授权";
    syncUI();
    try {
      const context = this.playback.context;
      if (!context) throw new Error("Web Audio unavailable");
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (currentSession !== this || this.socket.readyState !== WebSocket.OPEN) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      this.stream = stream;
      this.input = context.createMediaStreamSource(stream);
      this.processor = context.createScriptProcessor(1024, 1, 1);
      this.processor.onaudioprocess = event => this.capture(event.inputBuffer.getChannelData(0));
      this.sink = context.createGain();
      this.sink.gain.value = 0;
      this.input.connect(this.processor);
      this.processor.connect(this.sink);
      this.sink.connect(context.destination);
      // 从静音聊天升级时，权限被拒绝或设备不可用就保留原本的文字模式。
      if (!this.voice) {
        // 首轮推理后上游已锁定 instructions。复用原连接和视觉上下文，只协商输出。
        if (!this.send({ type: "session.update", session: {
          modalities: ["audio", "text"], max_response_output_tokens: 80,
        } })) {
          this.close("语音连接中断，请重新连接。");
          return;
        }
        this.voice = true;
      }
      statusNode.textContent = "正在听";
      this.prepareImages(draft);
    } catch {
      if (currentSession !== this) return;
      this.stream?.getTracks().forEach(track => track.stop());
      this.stream = null;
      statusNode.textContent = "麦克风不可用，可以发送文字";
      window.OmniUI?.toast?.("没有获得麦克风权限，仍可发送文字和图片。");
    } finally {
      this.requesting = false;
      syncUI();
    }
  }

  close(message = "已结束") {
    if (currentSession !== this) return;
    currentSession = null;
    clearTimeout(this.handshake);
    this.ready = false;
    this.trace("会话已结束");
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
    this.turns.abandon();
    this.settle(this.waiting, "会话已结束，未收到回答");
    if (this.active) this.settle(this.active.question, "会话已结束");
    this.active?.message?.box.classList.remove("partial");
    element("#meter").style.width = "0";
    element("#start").disabled = false;
    element("#stop").disabled = true;
    element("#send").disabled = true;
    resumeButton.hidden = true;
    statusNode.textContent = message;
    if (message !== "已结束" && (this.voice || this.waiting || this.active || !this.everSent)) {
      window.OmniUI?.toast?.(message);
    }
    syncUI();
  }

  capture(samples) {
    if (currentSession !== this || this.muted) return;
    let power = 0;
    for (const sample of samples) power += sample * sample;
    const rms = Math.sqrt(power / samples.length);
    element("#meter").style.width = Math.min(100, rms * 500) + "%";
    const { sampleRate: inputRate, currentTime } = this.playback.context;
    if (!this.playback.busy) {
      this.captureGate = null;
      this.send(encodeFrame(samples, inputRate));
      return;
    }

    let gate = this.captureGate;
    // 播放结束后的回声保护期仍属于同一次播放。
    const owner = this.playback.utterance || this.playback.sources.values().next().value?.response || gate?.owner;
    if (!gate || gate.owner !== owner || currentTime - gate.lastTime > 0.2) {
      gate = this.captureGate = new PlaybackSpeechGate(owner);
    }
    gate.lastTime = currentTime;
    const onset = gate.capture(samples, inputRate);
    if (!onset) return;
    this.interrupt(true);
    this.send(encodeFrame(onset, inputRate));
  }

  interrupt(fromSpeech = false) {
    this.captureGate = null;
    const response = this.active;
    const wasPlaying = this.playback.sources.size || this.playback.utterance;
    this.playback.stop(true);
    if (!response && !wasPlaying) return;
    // response.done 可能早于本地播放完成。已结束的响应只需停止本地节点。
    if (response) {
      this.finishResponse(true);
      // 确认语音时立即停播和封存旧回复。上游 VAD 根据随后送达的音频
      // 取消仍在运行的生成，避免浏览器用已自然结束的 ID 发出取消。
      if (!fromSpeech || !this.serverInterrupts) {
        this.send({ type: "response.cancel", response_id: response.id });
      }
    }
    this.trace("已打断，停止本地播放");
    statusNode.textContent = "已打断，正在听";
  }

  acceptImages(images) {
    if (!images.length) return true;
    if (!this.supportsImages || this.imageCount + images.length > maxImages || this.imageBytes + imageSize(images) > maxImageBytes) {
      window.OmniUI?.toast?.(this.supportsImages ? "本次会话的图片容量已满，请新建对话后再发送。" : "当前模型不支持图片，请切换服务或移除图片。");
      return false;
    }
    return true;
  }

  recordImages(images) {
    this.imageCount += images.length;
    this.imageBytes += imageSize(images);
  }

  prepareImages(draft) {
    const files = window.OmniUI?.files;
    const { images } = draft;
    // 授权麦克风不代表同意上传授权期间新增的图片，图文混合草稿也只手动提交。
    if (!this.stream || !images.length || draft.text.trim() || element("#text").value.trim() ||
        !sameImages(images, files) || this.socket.readyState !== WebSocket.OPEN ||
        this.waiting?.manual || !this.acceptImages(images)) return;
    this.interrupt();
    this.turns.abandon();
    this.send({ type: "input_audio_buffer.clear" });
    // 图片单独进入视觉上下文，下一段语音由 VAD 触发唯一一次回答。
    if (!this.send({ type:"conversation.item.create", item:{type:"message",role:"user",content:imageParts(images)} })) return;
    this.recordImages(images);
    const row = this.turns.prepared = renderMessage(null, "user", "图片已就绪，请说出问题…", true, false);
    row.images = images;
    window.OmniUI?.message?.(row);
    files.clear();
    this.trace("图片已加入语音上下文");
  }

  submit(draft = readDraft()) {
    const input = element("#text");
    const files = window.OmniUI?.files;
    const {images} = draft;
    const text = draft.text.trim() || (images.length ? "请描述图中的内容，并指出值得注意的细节。" : "");
    if (!text || !this.ready || this.socket.readyState !== WebSocket.OPEN || !this.acceptImages(images)) return;
    // 只有收到 response.created 后才有可取消的 ID，提前二次提交会把前一轮回答绑到新问题。
    if (this.waiting?.manual) {
      window.OmniUI?.toast?.("上一条消息正在提交，请稍候再发送。");
      return;
    }
    this.playback.resume();
    this.interrupt();
    this.turns.abandon();
    this.send({ type: "input_audio_buffer.clear" });
    if (!this.send({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [...imageParts(images), { type: "input_text", text }] },
    }) || !this.send({ type: "response.create" })) return;
    const row = renderMessage(null, "user", text);
    row.manual = true;
    row.images = images;
    this.everSent = true;
    this.recordImages(images);
    if (images.length) window.OmniUI?.message?.(row);
    this.waitForReply(row);
    if (input.value === draft.text) input.value = "";
    if (images.length && sameImages(images, files)) files.clear();
    statusNode.textContent = "正在处理…";
    syncUI();
  }

  receive(event) {
    if (event.event_id) {
      if (this.seen.has(event.event_id)) return;
      this.seen.add(event.event_id);
      if (this.seen.size > 2048) this.seen.delete(this.seen.values().next().value);
    }
    // 音频可能先于字幕结束。补写原行，不能让旧字幕重新播放或覆盖新回答。
    const replyId = event.response_id || event.response?.id;
    const row = this.audioOnlyRows.get(replyId);
    if (row && ["proxy.assistant_transcript", "response.output_audio_transcript.done",
                "response.audio_transcript.done", "response.output_text.done", "response.text.done",
                "response.content_part.done", "response.output_item.done", "response.done"].includes(event.type)) {
      if ((event.response?.status || event.status || "completed") !== "completed") return;
      const text = nativeSnapshot(event);
      if (!text) return;
      const local = event.type === "proxy.assistant_transcript";
      if (!local) this.audioOnlyRows.delete(replyId);
      captionResolved(row);
      row.label.textContent = local ? "助手 · 本机转写" : "助手";
      renderMessage(row, "assistant", text);
      return;
    }
    if (event.type === "session.created" || event.type === "session.updated") {
      this.supportsImages = event.session?.capabilities?.supports_image_input ?? this.supportsImages;
    }
    switch (event.type) {
      case "session.created":
        this.playback.configure(event.session);
        return this.onReady();
      case "session.updated": {
        this.playback.configure(event.session);
        const vad = event.session?.audio?.input?.turn_detection ?? event.session?.turn_detection;
        if (typeof vad?.interrupt_response === "boolean") {
          this.serverInterrupts = vad.interrupt_response;
        }
        break;
      }
      case "input_audio_buffer.speech_started":
        if (this.turns.start(event.item_id)) {
          this.trace("检测到开口");
          this.interrupt(true);
          statusNode.textContent = "正在听";
        }
        break;
      case "input_audio_buffer.speech_stopped":
      case "input_audio_buffer.committed":
        this.waitForReply(this.turns.finish(event.item_id, event.type === "input_audio_buffer.committed"));
        if (this.waiting && !this.turns.active) statusNode.textContent = "正在处理…";
        break;
      case "conversation.item.input_audio_transcription.completed":
      case "conversation.item.input_audio_transcription.failed":
        this.turns.transcribe(event);
        break;
      case "error":
      case "proxy_error": {
        const reason = event.error?.message || event.message || "连接异常";
        if (event.error?.code === "resource_exhausted" || /duplex_session_capacity_exhausted/.test(reason)) {
          this.close("语音模型的会话已被占用。请先结束其他通话，再点击开始对话。");
          break;
        }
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
      this.active = { id, audioText: "", text: "", hasAudio: false, question: this.waiting };
      this.waiting = null;
      return;
    }
    const response = this.active;
    if (!response || response.id !== id) return;
    switch (event.type) {
      case "response.output_audio.delta":
      case "response.audio.delta":
        if (this.voice && this.playback.queuePCM(event.delta, event.sample_rate_hz, response)) {
          if (!response.hasAudio && response.question) {
            this.trace("提交到有效音频首包 " + (Date.now() - response.question.sentAt) + " 毫秒");
          }
          response.hasAudio = true;
        }
        break;
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta":
        response.audioText += event.delta || "";
        break;
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done":
        response.audioText = nativeSnapshot(event) || response.audioText;
        break;
      case "response.output_text.delta":
      case "response.text.delta":
        response.text += event.delta || "";
        break;
      case "response.output_text.done":
      case "response.text.done":
        response.text = nativeSnapshot(event) || response.text;
        break;
      case "response.content_part.done":
      case "response.output_item.done": {
        const pair = nativeChannels(event);
        if (!preferredText(...pair)) break;
        // 按协议的整数下标重组分片。完整 item 替换对应分片，避免重放或乱序造成重复。
        const items = response.snapshots ??= Object.create(null);
        const item = items[event.output_index ?? 0] ??= Object.create(null);
        if (event.type === "response.output_item.done") item.full = pair;
        else item[event.content_index ?? 0] = pair;
        const content = Object.values(items).map(entry => entry.full || joinChannels(Object.values(entry)));
        response.snapshot = preferredText(...joinChannels(content));
        break;
      }
      case "response.cancelled":
      case "response.canceled":
      case "response.done": {
        const status = event.response?.status || event.status || "completed";
        const cancelled = event.type !== "response.done" || status !== "completed";
        if (cancelled) this.playback.stop();
        if (status === "failed") notify(event.response?.status_details?.error?.message || "回答生成失败");
        if (!cancelled) response.snapshot = nativeSnapshot(event) || response.snapshot;
        this.finishResponse(cancelled);
        statusNode.textContent = "可以继续说话";
        return;
      }
      default:
        return;
    }
    const text = assistantText(response);
    if (text && response.message?.body.textContent !== text) {
      response.message = renderMessage(response.message, "assistant", text, true);
    }
  }

  finishResponse(cancelled) {
    const response = this.active;
    this.active = null;
    this.completed.add(response.id);
    const text = assistantText(response);
    this.trace(cancelled ? "生成中断" : response.hasAudio ?
      (text ? "收到语音和原文" : "收到语音，原文缺失") : (text ? "仅收到文字" : "没有有效回答"));
    this.settle(response.question, cancelled ? "回答已中断" :
      (!text && !response.hasAudio ? "本轮未收到有效回答，可以重问" : ""));
    if (text || (!cancelled && response.hasAudio)) {
      const row = response.message = renderMessage(response.message, "assistant", text || "语音回复（转写中…）", false, Boolean(text));
      if (!text) {
        awaitCaption(row, "assistant");
        this.audioOnlyRows.set(response.id, row);
        if (this.audioOnlyRows.size > 32) this.audioOnlyRows.delete(this.audioOnlyRows.keys().next().value);
      }
    }
    // 只在完整响应结束且整轮没有可用 PCM 时朗读一次。
    if (this.voice && !cancelled && !response.hasAudio && text) this.playback.speak(text, response.message);
  }
}

function openSession(voice) {
  if (currentSession) return;
  currentSession = new RealtimeSession(voice);
  element("#start").disabled = true;
  element("#stop").disabled = false;
  statusNode.textContent = "连接中…";
  try {
    currentSession.start();
    syncUI();
  } catch {
    currentSession.close("无法启动语音，请检查浏览器权限后重试。");
  }
}
element("#start").onclick = () => {
  if (window.OmniUI?.files?.busy) return;
  if (!currentSession) return openSession(true);
  const session = currentSession;
  if (!session.ready || session.requesting || session.socket.readyState !== WebSocket.OPEN) return;
  const draft = readDraft();
  if (session.stream) return session.prepareImages(draft);
  session.interrupt();
  session.playback.resume();
  return session.beginMicrophone(draft);
};
element("#stop").onclick = () => currentSession?.close();
element("#send").onclick = () => {
  const files = window.OmniUI?.files;
  if (files?.busy || (!element("#text").value.trim() && !files?.images.length)) return;
  if (!currentSession) return openSession(false);
  currentSession.submit();
};
element("#text").onkeydown = event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
      (event.metaKey || event.ctrlKey || window.OmniUI?.enterSend?.() !== false)) {
    event.preventDefault();
    element("#send").onclick();
  }
};
resumeButton.onclick = () => currentSession?.playback.resume();
window.addEventListener("pagehide", () => currentSession?.close());
window.addEventListener("beforeunload", () => currentSession?.close());
