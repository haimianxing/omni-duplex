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
  dataset = {};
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

async function page({ microphone = true, handshake = true, initialText, images = [], history = [] } = {}) {
  const elements = {};
  const el = selector => elements[selector] ??= new Element();
  const sent = [], nodes = [], spoken = [], sockets = [], timers = new Set();
  const gain = { gain: {}, connect() {}, disconnect() {} };
  let processor, context, requests = 0;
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
    OmniUI: {
      files: { images, clear() { this.images = []; } },
      history: () => history,
      toast(message) { el("#toast").textContent = message; },
    },
    atob, btoa, console, AudioContext, WebSocket: Socket,
    location: { protocol: "http:", host: "localhost" },
    document: { querySelector: el, createElement: () => new Element() },
    navigator: { mediaDevices: { async getUserMedia() {
      requests++;
      if (typeof microphone === "function") await microphone();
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
    if (initialText === undefined) await el("#start").onclick();
    else {
      el("#text").value = initialText;
      await el("#send").onclick();
    }
    assert.equal(context.state, "running");
    await sockets.at(-1).onopen();
    if (handshake) await sockets.at(-1).onmessage({ data: JSON.stringify({ type: "session.created", session: {} }) });
  }
  await start();
  const emit = (type, data = {}) => sockets.at(-1).onmessage({
    data: JSON.stringify({ type, ...data }),
  });
  return {
    get requests() { return requests; },
    shell: globals.OmniUI,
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
        inputBuffer: { getChannelData: () => typeof level === "number" ? new Float32Array(2048).fill(level) : level },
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
  for (const rms of [0.025, 0.045, 0.095, 0.12, 0.07]) ui.frame(rms);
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
  ui.frame(0.001);
  assert.ok(!ui.nodes[0].stopped, "isolated noise should not stop playback");
  for (const rms of [0.025, 0.045, 0.09, 0.13, 0.075]) ui.frame(rms);
  assert.ok(ui.nodes[0].stopped);
  assert.equal(ui.sent.filter(d => d.type === "response.cancel").length, 0);
  assert.equal(ui.sent.filter(d => d.type === "input_audio_buffer.append").length, 1);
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

test("race: a confirmed microphone onset stops streamed PCM locally and leaves cancellation to VAD", async () => {
  const ui = await page();
  ui.emit("session.updated", { session: { audio: { input: {
    turn_detection: { type: "server_vad", interrupt_response: true },
  } } } });
  ui.emit("session.updated", { session: { modalities: ["audio", "text"] } });

  for (const [old, next, user] of [["a1", "a2", "u2"], ["a2", "a3", "u3"]]) {
    if (old === "a1") ui.create(old);
    ui.pcm(old);
    ui.pcm(old);
    const appends = ui.sent.filter(event => event.type === "input_audio_buffer.append").length;
    for (const rms of [0.025, 0.045, 0.095, 0.12, 0.07]) ui.frame(rms);
    assert.ok(ui.nodes.every(node => node.stopped), "local playback stops before server VAD");
    assert.equal(ui.sent.filter(event => event.type === "response.cancel").length, 0);
    assert.ok(ui.sent.filter(event => event.type === "input_audio_buffer.append").length > appends);

    ui.done(old);
    ui.pcm(old);
    assert.ok(ui.nodes.every(node => node.stopped), "late chunks must stay inaudible");
    ui.speak(user);
    ui.commit(user);
    ui.asr(user, user);
    ui.create(next);
  }
  ui.pcm("a3");
  assert.equal(ui.nodes.at(-1).stopped, undefined);
  assert.deepEqual(ui.messages("user"), ["u2", "u3"]);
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
  for (const rms of [0.025, 0.045, 0.09, 0.13, 0.075]) ui.frame(rms);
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

require("./capture_cases.cjs")({ page, test, assert });

require("./response_text_cases.cjs")({ page, test, assert });

const userRow = (ui, index = 0) => ui.el("#chat").children.filter(n => n.className === "msg user")[index];
const replyState = (ui, index = 0) => userRow(ui, index).children.find(n => n.className === "turn-note")?.textContent || "";

test("rounds: early final-ID captions bind to a pending VAD row instead of making a duplicate", async () => {
  const ui = await page();
  ui.speak("provisional");
  ui.emit("input_audio_buffer.speech_stopped", {item_id:"provisional"});
  ui.asr("final", "我的完整问题");
  ui.commit("final");
  ui.expire();
  assert.deepEqual(ui.messages("user"), ["我的完整问题"]);
});

test("rounds: missing captions reach an explicit end state and late originals still replace them", async () => {
  const ui = await page();
  ui.speak("t"); ui.commit("t");
  ui.create("a"); ui.pcm("a"); ui.done("a");
  ui.expire();
  assert.match(ui.messages("user")[0], /未能转写|字幕不可用/);
  assert.match(ui.messages("assistant")[0], /未能转写|字幕不可用/);
  ui.asr("t", "原始问题");
  ui.text("a", "原始回答");
  ui.expire();
  assert.deepEqual(ui.messages("user"), ["原始问题"]);
  assert.deepEqual(ui.messages("assistant"), ["原始回答"]);
});

test("rounds: missing and empty answers explain themselves without issuing a duplicate request", async () => {
  const ui = await page();
  ui.speak("1"); ui.commit("1"); ui.asr("1","第一句");
  ui.expire();
  assert.match(replyState(ui), /未收到|仍未/);
  assert.doesNotMatch(ui.el("#status").textContent, /正在处理/);
  ui.create("a"); ui.text("a","迟到的答案"); ui.done("a");
  assert.equal(replyState(ui),"");
  ui.speak("2"); ui.commit("2"); ui.create("b"); ui.done("b");
  assert.match(replyState(ui,1), /未收到|没有返回/);
  assert.deepEqual(ui.messages("assistant"),["迟到的答案"]);
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,0);
});

test("rounds: a superseded turn is marked, later status never attaches to its successor", async () => {
  const ui = await page();
  ui.speak("u1"); ui.commit("u1"); ui.create("old");
  ui.speak("u2"); ui.commit("u2"); ui.create("new");
  ui.done("old","cancelled"); ui.text("new","已回答"); ui.done("new");
  ui.expire();
  assert.match(replyState(ui),/打断|中断/);
  assert.equal(replyState(ui,1),"");
  assert.deepEqual(ui.messages("assistant"),["已回答"]);
});

test("text: a spoken question can be corrected explicitly without automatically resending it", async () => {
  const ui = await page();
  ui.speak("u1"); ui.commit("u1"); ui.asr("u1","测试听写");
  const fix = userRow(ui).children.find(n => n.className === "correct");
  assert.ok(fix);
  fix.onclick();
  assert.equal(ui.el("#text").value,"测试听写");
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,0);
  ui.submit("修正后的问题");
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,1);
});

test("text: switching to text closes the unfinished voice row without waiting forever", async () => {
  const ui = await page();
  ui.speak("pending");
  ui.submit("改用文字");
  ui.expire();
  assert.match(ui.messages("user")[0], /取消|未提交/);
  assert.equal(ui.messages("user")[1],"改用文字");
});

test("rounds: instructions clarify acronyms, ground features, and prohibit inventing device operations", async () => {
  const ui = await page();
  const prompt = ui.sent[0].session.instructions;
  assert.match(prompt,/ASR/);
  assert.match(prompt,/ASMR/);
  assert.match(prompt,/澄清|确认/);
  assert.match(prompt,/音效/);
  assert.match(prompt,/浏览器.{0,12}降噪/);
  assert.match(prompt,/不能保证|无法保证/);
  assert.match(prompt,/上下文|上文/);
});

test("rounds: unavailable captions are never counted as verified live text", async () => {
  const ui = await page();
  ui.speak("q"); ui.commit("q"); ui.create("r"); ui.pcm("r"); ui.done("r");
  ui.expire();
  const bodies = () => ui.el("#chat").children.filter(n => n.className !== "msg system")
    .map(n => n.children.find(c=>c.className === "body").dataset?.hasText);
  assert.deepEqual(bodies(), ["false","false"]);
  ui.asr("q","问题"); ui.text("r","答案");
  assert.deepEqual(bodies(), ["true","true"]);
});

test("race: model capacity refusal never looks like an active microphone", async () => {
  const ui = await page({handshake:false});
  assert.doesNotMatch(ui.el("#status").textContent,/正在听|连接成功/);
  ui.submit("等待连接时的草稿");
  assert.ok(!ui.sent.some(e=>e.type==="response.create"));
  ui.emit("error",{error:{code:"resource_exhausted",message:"duplex_session_capacity_exhausted: limit=1"}});
  assert.match(ui.el("#status").textContent,/占用|其他通话/);
  assert.equal(ui.el("#start").disabled,false);
  assert.equal(ui.el("#send").disabled,true);
  assert.equal(ui.sockets[0].readyState,3);
});

test("race: an unanswered handshake times out and can be retried", async () => {
  const ui = await page({handshake:false});
  ui.expire();
  assert.match(ui.el("#status").textContent,/超时/);
  assert.equal(ui.el("#start").disabled,false);
});

test("rounds: diagnostic timeline contains timings and statuses without recording question or answer", async () => {
  const ui = await page();
  ui.speak("q"); ui.commit("q"); ui.asr("q","绝密问题");
  ui.create("r"); ui.pcm("r"); ui.text("r","私密答案"); ui.done("r");
  const info = ui.el("#trace").textContent;
  assert.match(info,/首包/);
  assert.match(info,/毫秒/);
  assert.doesNotMatch(info,/绝密|私密/);
});

test("echo: interruption after generation annotates only the unplayed reply, even with late captions", async () => {
  const ui = await page();
  ui.create("first"); ui.pcm("first"); ui.done("first");
  ui.speak("next"); ui.commit("next"); ui.text("first", "上一轮原文");
  ui.create("second"); ui.pcm("second"); ui.text("second", "本轮原文"); ui.done("second");
  ui.nodes.at(-1).onended();
  ui.speak("third");
  const notes = ui.el("#chat").children.filter(box=>box.className === "msg assistant")
    .map(box=>box.children.find(child=>child.className === "turn-note")?.textContent);
  assert.deepEqual(notes, ["播放已打断", undefined]);
  assert.deepEqual(ui.messages("assistant"), ["上一轮原文", "本轮原文"]);
  assert.match(ui.el("#trace").textContent, /浏览器播放完毕/);
});

test("text: low-level PCM noise does not suppress the system voice or count as a useful response", async () => {
  const ui = await page();
  ui.create("quiet");
  ui.emit("response.output_audio.delta", { response_id: "quiet", delta: "AQD//w==" });
  ui.text("quiet", "正确的回答"); ui.done("quiet");
  assert.deepEqual(ui.spoken.map(item => item.text), ["正确的回答"]);
  ui.spoken[0].onstart();
  assert.match(ui.el("#trace").textContent, /系统朗读开始/);
  ui.speak("new");
  assert.match(ui.el("#chat").children.find(n=>n.className === "msg assistant")
    .children.find(n=>n.className === "turn-note")?.textContent || "", /播放已打断/);
  assert.doesNotMatch(ui.el("#trace").textContent, /正确的回答/);
});

test("echo: silent padding before speech maintains timing without triggering duplicate playback", async () => {
  const ui = await page();
  ui.create("r");
  ui.emit("response.output_audio.delta", { response_id: "r", delta: Buffer.alloc(4800).toString("base64") });
  ui.pcm("r"); ui.text("r","原生语音"); ui.done("r");
  assert.equal(ui.nodes.length, 2);
  assert.ok(ui.nodes[1].when >= ui.nodes[0].when + 0.1);
  assert.equal(ui.spoken.length, 0);
  ui.nodes[0].onended();
  assert.doesNotMatch(ui.el("#trace").textContent, /浏览器播放完毕/);
  ui.nodes[1].onended();
  assert.match(ui.el("#trace").textContent, /浏览器播放完毕/);
});

test("echo: blocked audio context can be distinguished from missing audio", async () => {
  const ui = await page();
  ui.context.state = "suspended";
  ui.context.onstatechange();
  assert.equal(ui.el("#resume").hidden, false);
  assert.match(ui.el("#trace").textContent, /播放暂停/);
  ui.context.state = "running";
  ui.context.onstatechange();
  assert.match(ui.el("#trace").textContent, /播放恢复/);
});

const photo = {url:"data:image/jpeg;base64,/9j/AQ==", name:"图片.jpg", width:1, height:1};
const itemsOf = ui => ui.sent.filter(event => event.type === "conversation.item.create").map(event => event.item);

test("text: typed first turn opens a silent session without microphone or system speech", async () => {
  const ui = await page({initialText:"你好"});
  assert.equal(ui.requests, 0);
  assert.deepEqual([...ui.sent[0].session.modalities], ["text"]);
  assert.equal(itemsOf(ui).length, 1);
  assert.equal(itemsOf(ui)[0].content[0].text,"你好");
  ui.create("r"); ui.text("r","答复"); ui.done("r");
  assert.equal(ui.spoken.length,0);
  assert.deepEqual(ui.messages("assistant"),["答复"]);
  await ui.el("#start").onclick();
  assert.equal(ui.requests,1);
  assert.equal(ui.sockets.length,1);
  assert.ok(ui.sent.filter(e=>e.type==="session.update").at(-1).session.modalities.includes("audio"));
});

test("text: image and text go in one user item, once, after connection with no audio capture", async () => {
  const ui = await page({initialText:"哪张更亮？",images:[photo,photo]});
  const parts = itemsOf(ui)[0].content;
  assert.deepEqual(Array.from(parts,p=>p.type),["input_image","input_image","input_text"]);
  assert.equal(parts[0].image_url,photo.url);
  assert.equal(parts[2].text,"哪张更亮？");
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,1);
  assert.equal(ui.requests,0);
  assert.equal(ui.shell.files.images.length,0);
  ui.create("first"); ui.text("first","第一张。"); ui.done("first");
  ui.submit("再说一次");
  assert.equal(itemsOf(ui)[1].content.length,1);
});

test("text: image-only message uses an explicit visual question and never drops a rejected attachment", async () => {
  const ui = await page({initialText:"",images:[photo]});
  assert.match(itemsOf(ui)[0].content.at(-1).text,/图/);
  ui.create("first"); ui.text("first","一张照片。"); ui.done("first");
  ui.emit("session.updated",{session:{capabilities:{supports_image_input:false}}});
  ui.shell.files.images = [photo];
  ui.submit("这是什么");
  assert.equal(itemsOf(ui).length,1);
  assert.equal(ui.shell.files.images.length,1);
  assert.match(ui.el("#toast").textContent,/图片/);
});

test("text: image plus voice waits for VAD, no duplicate question, no upload on mic denial", async () => {
  const ui = await page({images:[photo]});
  assert.equal(itemsOf(ui)[0].content[0].image_url,photo.url);
  assert.ok(!ui.sent.some(e=>e.type==="response.create"));
  ui.speak("q"); ui.commit("q"); ui.asr("q","这是什么？");
  assert.deepEqual(ui.messages("user"),["这是什么？"]);
  const noMic = await page({images:[photo],microphone:false});
  assert.equal(itemsOf(noMic).length,0);
  assert.equal(noMic.shell.files.images.length,1);
});

test("text: new socket restores a bounded chat context once without requesting extra answers", async () => {
  const history = [{type:"message",role:"user",content:[{type:"input_text",text:"蓝色"}]},
                   {type:"message",role:"assistant",content:[{type:"output_text",text:"是蓝色。"}]}];
  const ui=await page({initialText:"刚才是什么颜色？",history});
  await ui.emit("session.created",{session:{}});
  assert.deepEqual(itemsOf(ui).map(i=>i.role),["user","assistant","user"]);
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,1);
});

test("text: Shift Enter and composing never submit the current draft", async () => {
  const ui = await page();
  const input=ui.el("#text");
  input.value="保留";
  input.onkeydown({key:"Enter",shiftKey:true,preventDefault(){}});
  input.onkeydown({key:"Enter",isComposing:true,preventDefault(){}});
  assert.equal(itemsOf(ui).length,0);
  input.onkeydown({key:"Enter",preventDefault(){}});
  assert.equal(itemsOf(ui).length,1);
});

test("race: first send owns its original draft, not later input or attachments", async () => {
  const ui = await page({initialText:"第一条", images:[photo], handshake:false});
  const next = {...photo, url:photo.url + "new"};
  ui.el("#text").value = "第二条草稿";
  ui.shell.files.images = [next];
  await ui.emit("session.created", {session:{}});
  assert.deepEqual(itemsOf(ui)[0].content.map(p=>p.image_url || p.text), [photo.url,"第一条"]);
  assert.equal(ui.el("#text").value, "第二条草稿");
  assert.deepEqual(ui.shell.files.images,[next]);
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,1);
});

test("race: decoding the next attachment cannot suppress or clear a pending first message", async () => {
  const ui = await page({initialText:"已经发送",handshake:false});
  ui.shell.files.busy = true;
  ui.shell.files.clear = () => assert.fail("must not discard the new attachment");
  await ui.emit("session.created", {session:{}});
  assert.equal(itemsOf(ui)[0]?.content[0].text,"已经发送");
  assert.equal(ui.el("#text").value,"");
});

test("race: opening the microphone never auto-uploads a changed or mixed draft", async () => {
  for (const changed of ["text","attachment","preexisting"]) {
    let grant;
    const ui = await page({handshake:false, images:[photo], microphone:()=>new Promise(r=>{ grant=r; })});
    if (changed === "preexisting") ui.el("#text").value = "待发文字";
    const ready = ui.emit("session.created",{session:{}});
    if (changed === "text") ui.el("#text").value = "新增文字";
    if (changed === "attachment") ui.shell.files.images = [{...photo}];
    grant();
    await ready;
    assert.equal(itemsOf(ui).length,0,changed);
    assert.equal(ui.shell.files.images.length,1);
  }
});

test("race: closing socket cannot consume a voice image or display a fake success", async () => {
  const ui = await page();
  ui.shell.files.images = [photo];
  ui.sockets[0].readyState = 2;
  await ui.el("#start").onclick();
  assert.equal(itemsOf(ui).length,0);
  assert.equal(ui.shell.files.images.length,1);
  assert.deepEqual(ui.messages("user"),[]);
});

test("text: reject a repeat before response.created, preserve the draft, allow explicit interruption after it", async () => {
  const ui = await page({initialText:"第一条"});
  ui.shell.files.images = [photo];
  ui.submit("第二条");
  ui.el("#text").onkeydown({key:"Enter",preventDefault(){}});
  assert.equal(itemsOf(ui).length,1);
  assert.equal(ui.el("#text").value,"第二条");
  assert.equal(ui.shell.files.images.length,1);
  ui.create("original"); ui.text("original","首轮答复");
  ui.el("#send").onclick();
  assert.deepEqual(itemsOf(ui).map(i=>i.content.at(-1).text),["第一条","第二条"]);
  assert.deepEqual(ui.sent.filter(e=>e.type==="response.cancel").map(e=>e.response_id),["original"]);
  ui.done("original","cancelled");
  ui.create("second"); ui.text("second","次轮答复"); ui.done("second");
  assert.deepEqual(ui.messages("assistant"),["首轮答复","次轮答复"]);
});

test("text: microphone denial after text chat keeps the existing chat silent", async () => {
  const ui = await page({initialText:"首轮",microphone:false});
  ui.create("r1"); ui.text("r1","答复"); ui.done("r1");
  await ui.el("#start").onclick();
  assert.deepEqual(ui.sent.filter(e=>e.type==="session.update").at(-1).session.modalities,["text"]);
  ui.submit("下一轮"); ui.create("r2"); ui.text("r2","继续"); ui.done("r2");
  assert.equal(ui.requests,1);
  assert.equal(ui.sockets.length,1);
  assert.deepEqual(ui.spoken,[]);
});

test("text: restored history reserves image capacity for the current question and keeps newest images", async () => {
  const history = [];
  for (let i=0;i<4;i++) {
    const content = Array.from({length:2}, () => ({type:"input_image",image_url:photo.url+i}));
    content.push({type:"input_text",text:"旧问题"+i});
    history.push({type:"message",role:"user",content},
      {type:"message",role:"assistant",content:[{type:"output_text",text:"答案"+i}]});
  }
  const ui = await page({initialText:"新问题",images:[photo,photo],history});
  const items = itemsOf(ui);
  const urls = items.flatMap(i=>i.content).filter(p=>p.type==="input_image").map(p=>p.image_url);
  assert.equal(items.at(-1).content.at(-1).text,"新问题");
  assert.deepEqual(urls,[1,1,2,2,3,3].map(i=>photo.url+i).concat(photo.url,photo.url));
  assert.equal(items[0].content.at(-1).text,"旧问题0");
  assert.equal(history[0].content.length,3);
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,1);
});

test("text: unsupported historical pictures retain text without orphan assistant replies", async () => {
  const image = {type:"input_image",image_url:photo.url};
  const history = [
    {type:"message",role:"user",content:[image]},
    {type:"message",role:"assistant",content:[{type:"output_text",text:"孤立回答"}]},
    {type:"message",role:"user",content:[image,{type:"input_text",text:"旧问题"}]},
    {type:"message",role:"assistant",content:[{type:"output_text",text:"有问题的回答"}]},
  ];
  const ui = await page({initialText:"继续",handshake:false,history});
  await ui.emit("session.created",{session:{capabilities:{supports_image_input:false}}});
  assert.deepEqual(itemsOf(ui).map(i=>i.content.at(-1).text),["旧问题","有问题的回答","继续"]);
});

test("text: disabled Enter-to-send respects newline, composition and platform shortcuts", async () => {
  for (const modifier of ["metaKey","ctrlKey"]) {
    const ui = await page();
    ui.shell.enterSend = () => false;
    const input = ui.el("#text");
    input.value = "换行";
    const key = {key:"Enter",preventDefault(){ assert.fail("unexpected submit"); }};
    input.onkeydown(key);
    input.onkeydown({...key,[modifier]:true,isComposing:true});
    input.onkeydown({...key,[modifier]:true,keyCode:229});
    assert.equal(itemsOf(ui).length,0);
    input.onkeydown({...key,[modifier]:true,preventDefault(){}});
    assert.equal(itemsOf(ui).length,1);
  }
});

test("race: an unconfirmed text send cannot block retries forever or consume the next reply", async () => {
  const ui = await page({initialText:"第一条"});
  const previous = ui.sockets[0];
  ui.el("#text").value = "保留的草稿";
  ui.expire();
  assert.equal(ui.el("#text").value, "保留的草稿");
  assert.equal(ui.sent.filter(e=>e.type==="response.create").length,1);
  ui.el("#send").onclick();
  assert.equal(ui.sockets.length,2);
  await ui.sockets[1].onopen();
  await ui.emit("session.created",{session:{}});
  await previous.onmessage({data:JSON.stringify({type:"response.created",response:{id:"late"}})});
  await previous.onmessage({data:JSON.stringify({type:"response.text.done",response_id:"late",text:"过期回答"})});
  ui.create("second"); ui.text("second","新回答"); ui.done("second");
  assert.deepEqual(ui.messages("assistant"),["新回答"]);
  assert.equal(itemsOf(ui).at(-1).content[0].text,"保留的草稿");
});

test("race: a user retry after an unconfirmed manual send need not close an active microphone", async () => {
  const ui = await page();
  ui.submit("第一条"); ui.expire();
  ui.submit("新问题");
  assert.equal(ui.sockets.length,1);
  assert.equal(ui.sockets[0].readyState,1);
  assert.equal(itemsOf(ui).length,2);
  ui.frame(0.1);
  assert.equal(ui.sent.at(-1).type,"input_audio_buffer.append");
});

test("race: a websocket rejecting an image write never clears the tray", async () => {
  const ui = await page();
  ui.shell.files.images = [photo];
  const socket = ui.sockets[0];
  const send = socket.send.bind(socket);
  socket.send = data => {
    if (JSON.parse(data).type === "conversation.item.create") throw new Error("closed");
    send(data);
  };
  await ui.el("#start").onclick();
  ui.submit("查看这张图");
  assert.equal(ui.el("#text").value,"查看这张图");
  assert.deepEqual(ui.shell.files.images,[photo]);
  assert.deepEqual(itemsOf(ui),[]);
  assert.deepEqual(ui.messages("user"),[]);
});

test("text: switching to voice after a real visual answer keeps the native context and its instructions", async () => {
  const ui = await page({initialText:"哪天最远？", images:[photo]});
  ui.create("first"); ui.text("first","周六"); ui.done("first");
  const before = ui.sent.length;
  await ui.el("#start").onclick();
  const updates = ui.sent.slice(before).filter(event => event.type === "session.update");
  assert.equal(updates.length, 1);
  // 已初始化视觉上下文的服务拒绝在中途改写指令。这里只改变输出方式和长度。
  assert.deepEqual(Object.keys(updates[0].session).sort(), ["max_response_output_tokens","modalities"]);
  assert.ok(updates[0].session.modalities.includes("audio"));
  assert.equal(updates[0].session.max_response_output_tokens,80);
  assert.equal(ui.sockets.length,1);
  assert.equal(itemsOf(ui).length,1);
  ui.speak("q2"); ui.commit("q2"); ui.asr("q2","再说一次。");
  ui.create("second"); ui.pcm("second"); ui.text("second","最远是周六。"); ui.done("second");
  assert.equal(ui.nodes.length,1);
  assert.deepEqual(ui.messages("assistant"),["周六","最远是周六。"]);
});
