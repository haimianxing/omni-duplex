// Run the page's actual event handlers with deterministic browser and audio I/O.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const web = path.resolve(__dirname, "../omni_duplex/web");
const html = fs.readFileSync(path.join(web, "realtime.html"), "utf8");
assert.ok(html.includes('src="/realtime.js"'));
const script = fs.readFileSync(path.join(web, "realtime.js"), "utf8");

class Element {
  children = [];
  className = "";
  textContent = "";
  value = "";
  style = {};
  classList = { toggle() {}, remove() {}, add() {} };
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); }
  remove() {
    this.parent.children = this.parent.children.filter(child => child !== this);
  }
  addEventListener(type, handler) { this["on" + type] = handler; }
}

async function page({ microphone = true } = {}) {
  const elements = {};
  const el = selector => elements[selector] ??= new Element();
  const sent = [], nodes = [], spoken = [], sockets = [], timers = new Set();
  const gain = { gain: {}, connect() {}, disconnect() {} };
  let processor, context;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { sockets.push(this); }
    send(data) { sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  class AudioContext {
    state = "suspended";
    currentTime = 1;
    sampleRate = 48000;
    destination = {};
    constructor() { context = this; }
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
    createGain() { return gain; }
    createMediaStreamSource() { return gain; }
    createScriptProcessor() { return processor = { ...gain }; }
    createBuffer(channels, count, rate) {
      const samples = new Float32Array(count);
      return { duration: count / rate, getChannelData: () => samples };
    }
    createBufferSource() {
      return {
        connect(target) { this.target = target; },
        disconnect() {},
        start(when) { this.when = when; nodes.push(this); },
        stop() { this.stopped = true; },
      };
    }
  }
  const globals = {
    atob, btoa, console, AudioContext, WebSocket: Socket,
    location: { protocol: "http:", host: "localhost" },
    document: { querySelector: el, createElement: () => new Element() },
    navigator: { mediaDevices: { async getUserMedia() {
      if (!microphone) throw new Error("mic unavailable");
      return { getTracks: () => [] };
    } } },
    speechSynthesis: {
      speak(utterance) { spoken.push(utterance); },
      cancel() { for (const item of spoken) item.stopped = true; },
    },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    addEventListener() {},
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  };
  globals.window = globals;
  vm.runInNewContext(script, globals, { filename: "realtime.js" });
  async function start() {
    await el("#start").onclick();
    assert.equal(context.state, "running");
    await sockets.at(-1).onopen();
  }
  await start();
  const emit = (type, data = {}) => sockets.at(-1).onmessage({
    data: JSON.stringify({ type, ...data }),
  });
  return {
    sent, nodes, spoken, sockets, el, start, emit,
    get context() { return context; },
    expire() { for (const timer of [...timers]) { timers.delete(timer); timer(); } },
    submit(text) { el("#text").value = text; el("#send").onclick(); },
    messages(role) {
      return el("#chat").children.filter(box => box.className.split(" ").includes(role))
        .map(box => box.children.find(child => child.className === "body").textContent);
    },
    frame(level) {
      processor.onaudioprocess({
        inputBuffer: { getChannelData: () => new Float32Array(2048).fill(level) },
      });
    },
    speak(item_id) { emit("input_audio_buffer.speech_started", { item_id }); },
    commit(item_id) { emit("input_audio_buffer.committed", { item_id }); },
    asr(item_id, transcript) {
      emit("conversation.item.input_audio_transcription.completed", { item_id, transcript });
    },
    create(id) { emit("response.created", { response: { id } }); },
    done(id, status = "completed") { emit("response.done", { response: { id, status } }); },
    text(response_id, transcript) {
      emit("response.output_audio_transcript.done", { response_id, transcript });
    },
    pcm(response_id, event_id) {
      emit("response.output_audio.delta", { response_id, event_id, delta: "AEAAwA==" });
    },
  };
}

test("rounds: interrupted turns with missing and late transcripts keep their place", async () => {
  const ui = await page();
  ui.speak("u1");
  ui.commit("u1");
  ui.create("a1");
  ui.text("a1", "第一条回答");
  ui.speak("u2");
  ui.done("a1", "cancelled");
  ui.commit("u2");
  ui.create("a2");
  ui.text("a2", "第二条回答");
  ui.done("a2");
  ui.expire();
  assert.equal(ui.messages("user").length, 2);
  assert.ok(ui.messages("user").every(value => value && !value.includes("识别中")));
  ui.asr("u2", "新问题");
  ui.asr("u1", "旧问题");
  ui.asr("u1", "旧问题");
  assert.deepEqual(ui.messages("user"), ["旧问题", "新问题"]);
});

test("rounds: speech start without id binds its next commit, even if no ASR ever arrives", async () => {
  const ui = await page();
  ui.speak();
  ui.speak();
  ui.commit("u1");
  ui.create("a1");
  ui.done("a1");
  ui.speak();
  ui.commit("u2");
  ui.asr("u2", "第二句");
  ui.expire();
  assert.equal(ui.messages("user").length, 2);
  assert.match(ui.messages("user")[0], /语音/);
  assert.doesNotMatch(ui.messages("user")[0], /识别中/);
  assert.equal(ui.messages("user")[1], "第二句");
});

test("race: duplicate events and empty responses do not add bubbles or discard valid repeats", async () => {
  const ui = await page();
  ui.create("empty");
  assert.deepEqual(ui.messages("assistant"), []);
  ui.done("empty", "cancelled");
  for (const id of ["a1", "a2"]) {
    ui.create(id);
    ui.create(id);
    const delta = { response_id: id, event_id: "event-" + id, delta: "你好" };
    ui.emit("response.output_audio_transcript.delta", delta);
    ui.emit("response.output_audio_transcript.delta", delta);
    ui.done(id);
    ui.done(id);
  }
  assert.deepEqual(ui.messages("assistant"), ["你好", "你好"]);
});

test("race: late cancelled output and stale errors cannot disrupt a new response", async () => {
  const ui = await page();
  ui.create("old");
  ui.pcm("old");
  ui.pcm("old");
  ui.speak("u2");
  ui.speak("u2");
  assert.ok(ui.nodes.every(node => node.stopped));
  ui.commit("u2");
  ui.create("new");
  ui.pcm("new", "chunk1");
  ui.pcm("new", "chunk1");
  ui.pcm("old");
  ui.text("old", "过期内容");
  ui.done("old");
  ui.emit("error", { error: { message: "Response is not active: old" } });
  assert.equal(ui.nodes.length, 3);
  assert.deepEqual(ui.messages("assistant"), []);
  ui.speak("u3");
  assert.deepEqual(ui.sent.filter(d => d.type === "response.cancel").map(d => d.response_id),
    ["old", "new"]);
});

test("echo: queued PCM reaches the destination and post-playback echo uses the audio clock", async () => {
  const ui = await page();
  ui.create("a1");
  ui.pcm("a1");
  ui.pcm("a1");
  ui.text("a1", "你好");
  ui.done("a1");
  assert.equal(ui.nodes.length, 2);
  assert.equal(ui.nodes[0].target, ui.context.destination);
  assert.deepEqual([...ui.nodes[0].buffer.getChannelData(0)], [0.5, -0.5]);
  assert.ok(ui.nodes[1].when >= ui.nodes[0].when + ui.nodes[0].buffer.duration);
  assert.equal(ui.spoken.length, 0);
  for (const node of ui.nodes) node.onended();
  ui.frame(0.002);
  assert.equal(ui.sent.filter(d => d.type === "input_audio_buffer.append").length, 0);
  ui.context.currentTime += 1;
  ui.frame(0.002);
  assert.equal(ui.sent.filter(d => d.type === "input_audio_buffer.append").length, 1);
});

test("text: text generation stays interruptible and forwards the interrupting audio", async () => {
  const ui = await page();
  ui.submit("讲一个故事");
  ui.create("a1");
  ui.pcm("a1");
  ui.frame(0.14);
  ui.frame(0.14);
  assert.equal(ui.nodes[0].stopped, true);
  assert.ok(ui.sent.some(d => d.type === "input_audio_buffer.append"));
  ui.speak("u2");
  ui.commit("u2");
  ui.asr("u2", "停一下");
  assert.deepEqual(ui.messages("user"), ["讲一个故事", "停一下"]);
  assert.equal(ui.sent.filter(d => d.type === "response.cancel").length, 1);
  assert.equal(ui.sent.filter(d => d.type === "response.create").length, 1);
});

test("text: text-only output is spoken once, and barge-in stops speech synthesis", async () => {
  const ui = await page();
  ui.create("a1");
  ui.emit("response.output_text.done", { response_id: "a1", text: "一句话。" });
  ui.done("a1");
  ui.done("a1");
  ui.pcm("a1");
  assert.deepEqual(ui.spoken.map(item => item.text), ["一句话。"]);
  assert.equal(ui.nodes.length, 0);
  ui.speak("u2");
  assert.ok(ui.spoken[0].stopped);
  assert.deepEqual(ui.messages("assistant"), ["一句话。"]);
});

test("text: microphone denial still permits text and audio output", async () => {
  const ui = await page({ microphone: false });
  ui.submit("你好");
  assert.ok(ui.sent.some(d => d.type === "session.update"));
  assert.ok(ui.sent.some(d => d.type === "response.create"));
  ui.create("a1");
  ui.pcm("a1");
  assert.equal(ui.nodes.length, 1);
});

test("rounds: commit aliases the initial VAD id, native captions override local captions", async () => {
  const ui = await page();
  ui.speak("start1");
  ui.emit("input_audio_buffer.speech_stopped", { item_id: "start1" });
  ui.commit("commit1");
  const local = { item_id: "commit1", transcript: "临时转写", source: "local" };
  ui.emit("conversation.item.input_audio_transcription.completed", local);
  assert.deepEqual(ui.messages("user"), ["临时转写"]);
  ui.asr("start1", "原生转写");
  ui.emit("conversation.item.input_audio_transcription.completed", local);
  assert.deepEqual(ui.messages("user"), ["原生转写"]);
});

test("race: a stale socket and delayed close cannot mutate the replacement session", async () => {
  const ui = await page();
  ui.create("r1");
  ui.pcm("r1");
  const oldSocket = ui.sockets[0];
  ui.el("#stop").onclick();
  await ui.start();
  oldSocket.onclose();
  oldSocket.onmessage({ data: JSON.stringify({ type: "input_audio_buffer.speech_started" }) });
  ui.create("r1");
  ui.text("r1", "新会话");
  ui.done("r1");
  assert.deepEqual(ui.messages("user"), []);
  assert.deepEqual(ui.messages("assistant"), ["新会话"]);
  assert.equal(ui.nodes[0].stopped, true);
  assert.equal(ui.sockets[1].readyState, 1);
});

test("echo: local queue remains interruptible after upstream completion", async () => {
  const ui = await page();
  ui.create("r1");
  ui.pcm("r1");
  ui.done("r1");
  ui.frame(0.09);
  ui.frame(0.001);
  assert.ok(!ui.nodes[0].stopped, "isolated noise should not stop playback");
  ui.frame(0.08);
  ui.frame(0.08);
  assert.ok(ui.nodes[0].stopped);
  assert.equal(ui.sent.filter(d => d.type === "response.cancel").length, 0);
  assert.equal(ui.sent.filter(d => d.type === "input_audio_buffer.append").length, 2);
});

test("text: silent PCM falls back once while cancelled text never starts synthesis", async () => {
  const ui = await page();
  ui.create("r1");
  ui.emit("response.output_audio.delta", { response_id: "r1", delta: "AAAAAA==" });
  ui.text("r1", "有文字");
  ui.done("r1");
  ui.speak("u2");
  ui.commit("u2");
  ui.create("r2");
  ui.text("r2", "取消了");
  ui.done("r2", "cancelled");
  assert.deepEqual(ui.spoken.map(item => item.text), ["有文字"]);
});

test("rounds: delayed commit after the next speech start binds the older stopped turn", async () => {
  const ui = await page();
  ui.speak();
  ui.emit("input_audio_buffer.speech_stopped");
  ui.speak();
  ui.commit("u1");
  ui.emit("input_audio_buffer.speech_stopped");
  ui.commit("u2");
  ui.asr("u2", "第二句");
  ui.asr("u1", "第一句");
  assert.deepEqual(ui.messages("user"), ["第一句", "第二句"]);
});

test("race: a cancelled reply with only terminal output cannot create a new bubble", async () => {
  const ui = await page();
  ui.create("r1");
  ui.emit("response.done", { response: {
    id: "r1", status: "cancelled", output: [{ content: [{ text: "取消的答复" }] }],
  } });
  assert.deepEqual(ui.messages("assistant"), []);
  assert.equal(ui.spoken.length, 0);
});

test("rounds: voice session requests short Chinese answers within the output budget", async () => {
  const ui = await page();
  const { session } = ui.sent.find(event => event.type === "session.update");
  assert.match(session.instructions, /中文/);
  assert.ok(session.max_response_output_tokens > 0 && session.max_response_output_tokens <= 80);
  assert.equal(session.audio.input.turn_detection.interrupt_response, true);
});

test("rounds: the 640ms pause after 停一下 remains inside the question", async () => {
  const ui = await page();
  const vad = ui.sent[0].session.audio.input.turn_detection;
  assert.ok(vad.silence_duration_ms >= 750 && vad.silence_duration_ms <= 900);
});

test("race: server VAD owns the cancellation after interrupt_response is confirmed", async () => {
  const ui = await page();
  ui.emit("session.updated", { session: { turn_detection: { interrupt_response: true } } });
  ui.create("r1");
  ui.pcm("r1");
  ui.speak("u2");
  assert.ok(ui.nodes[0].stopped);
  assert.equal(ui.sent.filter(e => ["output_audio_buffer.clear", "response.cancel"].includes(e.type)).length, 0);
  ui.commit("u2");
  ui.create("r2");
  ui.submit("下一个问题");
  assert.deepEqual(ui.sent.filter(e => ["output_audio_buffer.clear", "response.cancel"].includes(e.type))
    .map(e => e.type), ["response.cancel"]);
});

test("echo: only played PCM is acknowledged, even when interrupted after response.done", async () => {
  const ui = await page();
  ui.emit("session.created", { session: {
    playback_commit_policy: "ack_only", capabilities: { supports_audio_truncate: true },
  } });
  ui.create("r1");
  const delta = Buffer.alloc(48000, 3).toString("base64");
  ui.emit("response.output_audio.delta", { response_id: "r1", delta });
  ui.done("r1");
  const reports = () => ui.sent.filter(e => e.type === "playback.ack");
  assert.equal(reports().length, 0, "queued audio is not yet audible");
  ui.context.currentTime = ui.nodes[0].when + 0.25;
  ui.expire();
  assert.equal(reports().at(-1)?.played_ms, 250);
  ui.context.currentTime = ui.nodes[0].when + 0.5;
  ui.frame(0.08);
  ui.frame(0.08);
  assert.equal(reports().at(-1).response_id, "r1");
  assert.equal(reports().at(-1).committed_ms, 500);
  assert.equal(reports().at(-1).truncate, true);
  ui.expire();
  assert.equal(reports().length, 2);
});

test("echo: playback ACK is cumulative across chunks and stops after the queue drains", async () => {
  const ui = await page();
  ui.emit("session.created", { session: { playback_commit_policy: "ack_only" } });
  ui.create("r1");
  const delta = Buffer.alloc(24000, 3).toString("base64");
  for (let i = 0; i < 2; ++i) ui.emit("response.output_audio.delta", { response_id: "r1", delta });
  ui.done("r1");
  for (const node of ui.nodes) {
    ui.context.currentTime = node.when + node.buffer.duration;
    node.onended();
  }
  ui.expire();
  assert.deepEqual(ui.sent.filter(e => e.type === "playback.ack").map(e => e.played_ms), [500, 1000]);
});

test("rounds: a late local assistant caption only patches its own audio-only row", async () => {
  const ui = await page();
  ui.create("audio");
  ui.pcm("audio");
  ui.done("audio");
  ui.create("native");
  ui.text("native", "第二轮原文");
  ui.done("native");
  for (const id of ["unknown", "native", "audio", "audio"]) {
    ui.emit("proxy.assistant_transcript", { response_id: id, transcript: "第一轮字幕", source: "local" });
  }
  assert.deepEqual(ui.messages("assistant"), ["第一轮字幕", "第二轮原文"]);
  assert.equal(ui.spoken.length, 1, "captions are never synthesized again");
  assert.equal(ui.nodes.length, 1);
  ui.text("audio", "迟到的原生字幕");
  assert.deepEqual(ui.messages("assistant"), ["迟到的原生字幕", "第二轮原文"]);
});
