"use strict";

module.exports = ({ page, test, assert }) => {
  function sentLevels(ui) {
    return ui.sent.filter(e => e.type === "input_audio_buffer.append").map(e =>
      Number((Buffer.from(e.audio, "base64").readInt16LE(0) / 32768).toFixed(3)));
  }

  function play(ui, id) {
    ui.create(id);
    ui.pcm(id);
    ui.done(id);
  }

  test("echo: retain the soft onset once two strong frames confirm an interruption", async () => {
    const ui = await page();
    play(ui, "story");
    for (const level of [0.011, 0.018, 0.025, 0.07]) ui.frame(level);
    assert.deepEqual(sentLevels(ui), []);
    assert.ok(!ui.nodes[0].stopped);
    ui.frame(0.055);
    assert.ok(ui.nodes[0].stopped);
    ui.frame(0.02);
    assert.deepEqual(sentLevels(ui), [0.011, 0.018, 0.025, 0.07, 0.055, 0.02]);
  });

  test("echo: pre-roll is duration bounded and a steady quiet background is excluded", async () => {
    for (const rate of [44100, 48000, 96000]) {
      const ui = await page();
      ui.context.sampleRate = rate;
      play(ui, "story");
      for (let i = 0; i < 35; i++) ui.frame(0.008);
      for (const level of [0.014, 0.021, 0.025, 0.031, 0.04, 0.06]) ui.frame(level);
      const levels = sentLevels(ui);
      assert.ok((levels.length - 2) * 2048 / rate <= 0.2);
      assert.deepEqual(levels, [0.014, 0.021, 0.025, 0.031, 0.04, 0.06]);
    }
  });

  test("echo: a click across two adjacent audio blocks does not stop playback", async () => {
    const ui = await page();
    play(ui, "story");
    const before = new Float32Array(2048);
    const after = new Float32Array(2048);
    before.fill(0.9, 2028);
    after.fill(-0.9, 0, 20);
    ui.frame(before);
    ui.frame(after);
    assert.ok(!ui.nodes[0].stopped);
    assert.deepEqual(sentLevels(ui), []);
    ui.frame(0.09);
    ui.frame(0.08);
    assert.deepEqual(sentLevels(ui), [0.09, 0.08]);
  });

  test("echo: cancelled or stale playback must not donate a frame to the next turn", async () => {
    const ui = await page();
    ui.create("old");
    ui.pcm("old");
    ui.frame(0.018);
    ui.frame(0.07);
    ui.done("old", "cancelled");
    play(ui, "new");
    ui.frame(0.08);
    assert.ok(!ui.nodes[1].stopped);
    ui.context.currentTime += 1;
    ui.frame(0.09);
    assert.ok(!ui.nodes[1].stopped);
    ui.frame(0.1);
    assert.deepEqual(sentLevels(ui), [0.09, 0.1]);
  });

  test("echo: a natural PCM end keeps the same speech onset through the echo tail", async () => {
    const ui = await page();
    play(ui, "story");
    ui.frame(0.014);
    ui.frame(0.07);
    ui.nodes[0].onended();
    ui.context.currentTime += 0.043;
    ui.frame(0.075);
    assert.deepEqual(sentLevels(ui), [0.014, 0.07, 0.075]);
    assert.equal(ui.sent.filter(e => e.type === "response.cancel").length, 0);
  });

  test("echo: unconfirmed soft audio expires when playback gives way to listening", async () => {
    const ui = await page();
    play(ui, "story");
    ui.frame(0.012);
    ui.frame(0.031);
    ui.nodes[0].onended();
    ui.context.currentTime += 0.4;
    ui.frame(0.008);
    play(ui, "next");
    ui.frame(0.06);
    ui.frame(0.075);
    assert.deepEqual(sentLevels(ui), [0.008, 0.06, 0.075]);
  });
};
