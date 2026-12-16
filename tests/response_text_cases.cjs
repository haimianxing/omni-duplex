"use strict";

module.exports = ({ page, test, assert }) => {
  for (const [type, payload] of [
    ["response.content_part.done", { part: { type: "output_audio", transcript: "原生完整字幕" } }],
    ["response.output_item.done", { item: { content: [{ type: "output_text", text: "原生完整字幕" }] } }],
    ["response.output_item.done", { response: { id: "r", item: { content: [{ transcript: "原生完整字幕" }] } } }],
  ]) {
    test("rounds: native-snapshot reads " + type + " via " + Object.keys(payload)[0], async () => {
      const ui = await page();
      ui.create("r");
      ui.pcm("r");
      ui.emit("response.output_audio_transcript.delta", { response_id: "r", delta: "原" });
      ui.emit(type, { response_id: "r", ...payload });
      ui.done("r");
      assert.deepEqual(ui.messages("assistant"), ["原生完整字幕"]);
      assert.equal(ui.spoken.length, 0);
    });
  }

  test("rounds: native-snapshot final output replaces a clipped delta and deduplicates channels", async () => {
    const ui = await page();
    ui.create("r");
    ui.emit("response.output_audio_transcript.delta", { response_id: "r", delta: "开" });
    ui.emit("response.done", { response: { id: "r", status: "completed", output: [
      { role: "assistant", content: [
        { type: "output_audio", transcript: "开头和结尾" },
        { type: "output_text", text: "开头和结尾" },
      ] },
    ] } });
    assert.deepEqual(ui.messages("assistant"), ["开头和结尾"]);
    assert.deepEqual(ui.spoken.map(item => item.text), ["开头和结尾"]);
  });

  test("rounds: native-snapshot whitespace transcript cannot mute valid text", async () => {
    const ui = await page();
    ui.create("r");
    ui.emit("response.output_text.done", { response_id: "r", text: "可以朗读" });
    ui.text("r", "  ");
    ui.done("r");
    assert.deepEqual(ui.messages("assistant"), ["可以朗读"]);
    assert.deepEqual(ui.spoken.map(item => item.text), ["可以朗读"]);
  });

  test("rounds: native-snapshot preserves distinct text parts and repeated words", async () => {
    const ui = await page();
    ui.create("r");
    ui.emit("response.done", { response: { id: "r", status: "completed", output: [
      { content: [{ transcript: "  ", text: "对，" }, { text: "对，" }, { text: "接着说。" }] },
    ] } });
    assert.deepEqual(ui.messages("assistant"), ["对，对，接着说。"]);
  });

  test("rounds: native-snapshot orders separate completed parts even when the end event has no text", async () => {
    const ui = await page();
    ui.create("r");
    for (const [index, text] of [[1, "后半句"], [0, "前半句，"], [1, "后半句"]]) {
      ui.emit("response.content_part.done", { response_id: "r", output_index: 0, content_index: index, part: { text } });
    }
    ui.emit("response.output_item.done", { response_id: "r", output_index: 1, item: { content: [{ text: "。" }] } });
    ui.done("r");
    assert.deepEqual(ui.messages("assistant"), ["前半句，后半句。"]);
    assert.deepEqual(ui.spoken.map(item => item.text), ["前半句，后半句。"]);
  });

  test("race: native-snapshot late item replaces a local caption without replaying or waking cancelled rows", async () => {
    const ui = await page();
    ui.create("closed");
    ui.done("closed", "cancelled");
    ui.create("r");
    ui.pcm("r");
    ui.done("r");
    ui.emit("proxy.assistant_transcript", { response_id: "r", transcript: "本机识别" });
    ui.create("current");
    for (const id of ["r", "closed"]) {
      ui.emit("response.output_item.done", { response: { id }, item: { content: [{ transcript: "原文" }] } });
      ui.emit("proxy.assistant_transcript", { response_id: id, transcript: "过期本机字幕" });
    }
    ui.text("current", "新一轮");
    assert.deepEqual(ui.messages("assistant"), ["原文", "新一轮"]);
    assert.equal(ui.spoken.length, 0);
    assert.equal(ui.nodes.length, 1);
  });
};
