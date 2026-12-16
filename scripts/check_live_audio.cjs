#!/usr/bin/env node
"use strict";

// 手动联调。测试结果只输出计数、时间和信号峰值，避免记录音频、对话和服务凭据。
const fs = require("node:fs");
const { parseArgs } = require("node:util");

const usage = "node scripts/check_live_audio.cjs [--allow-missing-captions] [--with-image] first.wav second.wav";
let stage = "检查参数和本地文件";

function readMonoWav(file) {
  const size = fs.statSync(file).size;
  if (size < 44 || size > 16 * 1024 * 1024) throw new Error();
  const data = fs.readFileSync(file);
  if (data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error();
  }
  let mono = false;
  let samples = false;
  for (let pos = 12; pos + 8 <= data.length;) {
    const chunk = data.toString("ascii", pos, pos + 4);
    const length = data.readUInt32LE(pos + 4);
    if (pos + 8 + length > data.length) throw new Error();
    if (chunk === "fmt " && length >= 16) mono = data.readUInt16LE(pos + 10) === 1;
    if (chunk === "data" && length > 0) samples = true;
    pos += 8 + length + (length % 2);
  }
  if (!mono || !samples) throw new Error();
  return data.toString("base64");
}

async function requireIdle(origin) {
  stage = "检查本机代理 /healthz";
  const reply = await fetch(origin + "/healthz", {
    redirect: "error", signal: AbortSignal.timeout(4000),
  });
  if (!reply.ok) throw new Error();
  const health = await reply.json();
  if (health.active_session) {
    stage = "代理已有活动会话，已退出以免抢占";
    throw new Error();
  }
  if (health.ok !== true || health.active_session !== false) throw new Error();
}

// 此函数在测试页面内执行。音源和被测页面使用实际的浏览器音频时钟。
function instrumentPage() {
  const probe = window.audioProbe = {
    ready: false, errors: 0, captions: 0, responses: [], secondAt: null,
    stopAt: null, remainingMs: 0, tailPeak: 0, tailSamples: 0,
  };
  navigator.mediaDevices.getUserMedia = async () => {
    const context = new AudioContext();
    await context.resume();
    const mic = context.createMediaStreamDestination();
    window.injectQuestion = async ({ wav, second }) => {
      const source = context.createBufferSource();
      source.buffer = await context.decodeAudioData(Uint8Array.from(atob(wav), c => c.charCodeAt(0)).buffer);
      if (source.buffer.numberOfChannels !== 1) throw new Error();
      source.connect(mic);
      if (second) probe.secondAt = performance.now();
      source.start();
    };
    return mic.stream;
  };

  // 在页面处理 delta 之前标记所属响应，避免把旧音频尾段当成新回答。
  const responses = new Map();
  let currentAudio;
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args);
      this.addEventListener("close", () => probe.errors++);
      this.addEventListener("message", message => {
        if (typeof message.data !== "string") return;
        const event = JSON.parse(message.data);
        const id = event.response_id || event.response?.id;
        if (event.type === "session.created") probe.ready = true;
        if (event.type === "error" || event.type === "proxy_error") probe.errors++;
        if (event.type === "conversation.item.input_audio_transcription.completed" &&
            (event.transcript || event.text || "").trim()) probe.captions++;
        if (event.type === "response.created" && id && !responses.has(id)) {
          const info = { peak: 0, done: false };
          responses.set(id, info);
          probe.responses.push(info);
        }
        if (event.type === "response.done") {
          const status = event.response?.status || event.status || "completed";
          if (status === "failed") probe.errors++;
          if (responses.has(id)) responses.get(id).done = status === "completed";
        }
        if (["response.output_audio.delta", "response.audio.delta"].includes(event.type)) {
          currentAudio = id ? responses.get(id) : probe.responses.at(-1);
        }
      });
    }
  };

  const analysers = new Map();
  const outputs = new WeakMap();
  const prototype = AudioBufferSourceNode.prototype;
  const connect = prototype.connect;
  const start = prototype.start;
  const stop = prototype.stop;
  prototype.connect = function(destination, ...args) {
    if (currentAudio && destination === this.context.destination) {
      const info = currentAudio;
      if (!analysers.has(info)) {
        const analyser = this.context.createAnalyser();
        analyser.fftSize = 1024;
        analysers.set(info, analyser);
        const samples = new Float32Array(analyser.fftSize);
        setInterval(() => {
          analyser.getFloatTimeDomainData(samples);
          let peak = 0;
          for (const value of samples) peak = Math.max(peak, Math.abs(value));
          info.peak = Math.max(info.peak, peak);
          if (info === probe.responses[0] && probe.stopAt !== null &&
              performance.now() - probe.stopAt >= 120) {
            probe.tailPeak = Math.max(probe.tailPeak, peak);
            probe.tailSamples++;
          }
        }, 15);
      }
      connect.call(this, analysers.get(info));
      outputs.set(this, { info });
    }
    return connect.call(this, destination, ...args);
  };
  prototype.start = function(when = 0, ...args) {
    const output = outputs.get(this);
    if (output) output.end = Math.max(when, this.context.currentTime) + this.buffer.duration;
    return start.call(this, when, ...args);
  };
  prototype.stop = function(...args) {
    const output = outputs.get(this);
    if (output && output.info === probe.responses[0] && probe.secondAt !== null) {
      probe.stopAt ??= performance.now();
      probe.remainingMs = Math.max(probe.remainingMs, (output.end - this.context.currentTime) * 1000);
    }
    return stop.apply(this, args);
  };
}

async function checkPage(page, origin, questions, allowMissing, withImage) {
  await page.addInitScript(instrumentPage);
  await page.route("**/*", route => {
    if (new URL(route.request().url()).origin !== origin) return route.abort();
    return route.continue();
  });
  stage = "加载实时语音页面";
  await page.goto(origin, { timeout: 10000 });
  if (withImage) {
    stage = "准备白底蓝色圆形图片";
    // 固定测试图在隔离的测试页面中生成，不读取用户相册或剪贴板。
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 320;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0,0,320,320);
      ctx.fillStyle = "#2143eb";
      ctx.beginPath();
      ctx.arc(160,160,105,0,2*Math.PI);
      ctx.fill();
      return canvas.toDataURL().split(",")[1];
    });
    const selected = page.waitForEvent("filechooser", { timeout: 5000 });
    await page.locator("#add").click({ timeout: 5000 });
    await (await selected).setFiles({name:"sample.png", mimeType:"image/png", buffer:Buffer.from(png,"base64")});
    await page.getByRole("button", {name:"配图说话"}).waitFor({ timeout: 6000 });
  }
  await requireIdle(origin);
  stage = "等待模型会话和模拟麦克风";
  await page.locator("#start").click({ timeout: 5000 });
  async function waitFor(condition, timeout) {
    await page.waitForFunction(condition, null, { timeout });
    if (await page.evaluate(() => audioProbe.errors)) throw new Error();
  }
  await waitFor(() => audioProbe.errors || (window.injectQuestion && audioProbe.ready), 20000);
  stage = "等待第一轮语音和文字";
  await page.evaluate(wav => window.injectQuestion({ wav, second: false }), questions[0]);
  await waitFor(() => audioProbe.errors || (audioProbe.responses[0]?.peak > 0.01 &&
    document.querySelector('.assistant .body[data-has-text="true"]')?.textContent.trim()), 60000);
  if (withImage) {
    stage = "检查首轮语音是否引用图片内容";
    const reply = await page.locator(".assistant .body").first().textContent();
    if (!/蓝|藍/.test(reply) || !/圆|圓/.test(reply) ||
        await page.locator(".msg.user .message-images img").count() !== 1) throw new Error();
  }
  await page.waitForTimeout(250);
  stage = "注入第二轮语音并等待新回答";
  await page.evaluate(wav => window.injectQuestion({ wav, second: true }), questions[1]);
  await waitFor(() => audioProbe.errors || (audioProbe.responses[1]?.done && audioProbe.responses[1]?.peak > 0.01), 60000);
  stage = "等待两轮字幕";
  await waitFor(() => audioProbe.errors || (
    document.querySelectorAll('.user .body[data-has-text="true"]').length >= 2 &&
    document.querySelectorAll('.assistant .body[data-has-text="true"]').length >= 2
  ), allowMissing ? 2000 : 22000)
    .catch(error => { if (error.name !== "TimeoutError") throw error; });
  await page.waitForTimeout(500);
}

async function report(page, browserErrors, allowMissing, completed) {
  const stats = await summary(page, browserErrors);
  const pass = completed && stats.users === 2 && stats.assistants === 2 && stats.textReplies === 2 &&
    stats.responses === 2 && stats.peaks.every(peak => peak > 0.01) && stats.cut &&
    !stats.errors && !stats.browserErrors && (allowMissing || stats.captions === 2);
  console.log(JSON.stringify({ pass, ...(!completed && { stage }), ...stats }));
  if (!pass) process.exitCode = 1;
}

async function summary(page, browserErrors) {
  const result = await page.evaluate(() => {
    const users = [...document.querySelectorAll(".msg.user .body")];
    const assistants = [...document.querySelectorAll(".msg.assistant .body")];
    const probe = window.audioProbe;
    const stopDelay = probe.stopAt === null ? null : Math.round(probe.stopAt - probe.secondAt);
    return {
      users: users.length, assistants: assistants.length,
      textReplies: assistants.filter(node => node.dataset.hasText === "true" && node.textContent.trim()).length,
      captions: users.filter(node => node.dataset.hasText === "true" && node.textContent.trim()).length,
      captionEvents: probe.captions,
      responses: probe.responses.length,
      peaks: probe.responses.map(response => Number(response.peak.toFixed(5))),
      cut: stopDelay !== null && probe.remainingMs > 100 && probe.tailSamples >= 10 &&
        probe.tailPeak < 0.001,
      stopDelayMs: stopDelay,
      queuedAtStopMs: Math.round(probe.remainingMs),
      oldTailPeak: Number(probe.tailPeak.toFixed(5)),
      errors: probe.errors,
    };
  });
  return { ...result, browserErrors };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "allow-missing-captions": { type: "boolean" }, "with-image": {type:"boolean"}, help: { type: "boolean" } },
  });
  if (values.help) { console.log(usage); return; }
  if (positionals.length !== 2) { console.error(usage); throw new Error(); }
  const questions = positionals.map(readMonoWav);
  stage = "确认 OMNI_CHECK_URL 为本机代理根地址";
  const url = new URL(process.env.OMNI_CHECK_URL || "http://127.0.0.1:8765");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
      url.pathname !== "/" || url.search || url.hash) throw new Error();
  await requireIdle(url.origin);
  stage = "加载可选依赖 playwright";
  const { chromium } = require("playwright");
  stage = "启动 Chrome，可用 OMNI_CHROME_PATH 指向本机浏览器";
  const browser = await chromium.launch({
    ...(process.env.OMNI_CHROME_PATH ? { executablePath: process.env.OMNI_CHROME_PATH } : { channel: "chrome" }),
    headless: true,
    args: ["--mute-audio", "--autoplay-policy=user-gesture-required", "--disable-background-networking"],
  });
  try {
    const page = await browser.newPage();
    const allowMissing = values["allow-missing-captions"];
    let browserErrors = 0;
    page.on("pageerror", () => browserErrors++);
    try {
      let completed = false;
      try {
        await checkPage(page, url.origin, questions, allowMissing, values["with-image"]);
        completed = true;
      } catch {
        // 页面超时或上游错误也要保留已完成阶段的统计。
      }
      await report(page, browserErrors, allowMissing, completed);
    } finally {
      const stop = page.locator("#stop");
      if (await stop.isEnabled({ timeout: 1000 }).catch(() => false)) {
        await stop.click({ timeout: 1500 }).catch(() => {});
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch(() => {
  console.error(JSON.stringify({ pass: false, stage }));
  process.exitCode = 1;
});
