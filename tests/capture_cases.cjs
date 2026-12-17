"use strict";

module.exports = ({ page, test, assert }) => {
  function sentLevels(ui) {
    const levels = [];
    for (const { audio } of ui.sent.filter(e => e.type === "input_audio_buffer.append")) {
      const pcm = Buffer.from(audio, "base64");
      for (let i = 0; i < pcm.length; i += 2) {
        const current = Number((pcm.readInt16LE(i) / 32768).toFixed(3));
        if (levels.at(-1) !== current) levels.push(current);
      }
    }
    return levels;
  }

  function samplesFromWav(dir, name) {
    const raw = require("node:fs").readFileSync(require("node:path").join(__dirname,
      "../docs/benchmarks/duplex-2026-12-17", dir, name + ".wav"));
    for (let offset = 12; offset + 8 <= raw.length;) {
      const length = raw.readUInt32LE(offset + 4);
      if (raw.toString("ascii", offset, offset + 4) === "data") {
        const out = new Float32Array(length);
        for (let i = 0; i < length; i += 2) {
          const sample = raw.readInt16LE(offset + 8 + i) / 32768;
          out[i] = sample;
          out[i + 1] = sample;
        }
        return out;
      }
      offset += 8 + length + (length % 2);
    }
    throw new Error("WAV fixture lacks PCM data");
  }

  function inject(ui, samples, gain = 1) {
    let stoppedAt = null;
    for (let offset = 0; offset < samples.length; offset += 1024) {
      const frame = new Float32Array(1024);
      frame.set(samples.slice(offset, offset + 1024).map(x => x * gain));
      ui.context.currentTime += frame.length / ui.context.sampleRate;
      ui.frame(frame);
      if (stoppedAt === null && ui.nodes[0].stopped) stoppedAt = (offset + frame.length) / 48;
    }
    return stoppedAt;
  }

  test("echo: isolated Mandarin backchannels keep playback and never open an upstream turn", async () => {
    for (const [dir, name] of [["fixtures", "feedback"], ["followup-fixtures", "right"],
      ["followup-fixtures", "mm_tw"], ["followup-fixtures", "right_tw"]]) {
      const ui = await page();
      play(ui, "story");
      assert.equal(inject(ui, samplesFromWav(dir, name)), null, name);
      inject(ui, new Float32Array(48000 / 4));
      assert.deepEqual(sentLevels(ui), [], name);
    }
  });

  test("echo: stationary background sound does not qualify as sustained quiet speech", async () => {
    const hum = Float32Array.from({ length: 21600 }, (_, i) =>
      0.035 * Math.sin(2 * Math.PI * 160 * i / 48000));
    for (const noise of [samplesFromWav("fixtures", "noise"), hum]) {
      for (const offset of [0, 137, 360, 723]) {
        const ui = await page();
        play(ui, "story");
        const withOffset = new Float32Array(noise.length + offset);
        withOffset.set(noise, offset);
        assert.equal(inject(ui, withOffset), null, "noise at capture offset " + offset);
        assert.deepEqual(sentLevels(ui), []);
      }
    }
  });

  test("echo: the clear interruption fast path stays under 140 ms on the original corpus", async () => {
    for (const name of ["checkout-second", "topology-second"]) {
      const ui = await page();
      play(ui, "story");
      const ms = inject(ui, samplesFromWav("fixtures", name));
      assert.ok(ms !== null && ms < 140, name + ": " + ms);
    }
  });

  test("echo: a soft interruption qualifies without a loud frame", async () => {
    const ui = await page();
    play(ui, "story");
    const ms = inject(ui, samplesFromWav("followup-fixtures", "soft"), 0.55);
    assert.ok(ms !== null && ms < 360, "soft onset: " + ms);
    assert.ok(sentLevels(ui).length);
  });

  test("echo: speech after a short backchannel prefix can still interrupt", async () => {
    const ui = await page();
    play(ui, "story");
    const ms = inject(ui, samplesFromWav("followup-fixtures", "preface"));
    assert.ok(ms !== null && ms > 180 && ms < 900, "prefix onset: " + ms);
  });

  function play(ui, id) {
    ui.create(id);
    ui.pcm(id);
    ui.done(id);
  }

  test("echo: retain the quiet onset once continued speech confirms an interruption", async () => {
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

  test("echo: pre-roll is bounded and a steady quiet background is excluded", async () => {
    for (const rate of [44100, 48000, 96000]) {
      const ui = await page();
      ui.context.sampleRate = rate;
      play(ui, "story");
      for (let i = 0; i < 35; i++) ui.frame(0.008);
      assert.deepEqual(sentLevels(ui), []);
      const speech = [0.021, 0.025, 0.031, 0.04, 0.06];
      for (const level of speech) ui.frame(level);
      for (let i = 0; i < 8 && !ui.nodes[0].stopped; i++) ui.frame(0.06);
      assert.ok(ui.nodes[0].stopped);
      assert.deepEqual(sentLevels(ui), speech);
      const chunks = ui.sent.filter(e => e.type === "input_audio_buffer.append");
      assert.ok(chunks[0].duration_ms <= 250);
    }
  });

  test("echo: a click across blocks is excluded from the next speech onset", async () => {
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
    for (const rms of [0.09, 0.04, 0.075, 0.12, 0.085]) ui.frame(rms);
    assert.deepEqual(sentLevels(ui), [0.09, 0.04, 0.075, 0.12, 0.085]);
  });

  test("echo: cancelled or stale playback cannot donate a frame to the next turn", async () => {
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
    for (const rms of [0.09, 0.035, 0.11, 0.06, 0.13]) ui.frame(rms);
    assert.deepEqual(sentLevels(ui), [0.09, 0.035, 0.11, 0.06, 0.13]);
  });

  test("echo: natural PCM completion preserves the same onset through the echo tail", async () => {
    const ui = await page();
    play(ui, "story");
    for (const rms of [0.014, 0.07, 0.075, 0.08]) ui.frame(rms);
    ui.nodes[0].onended();
    ui.context.currentTime += 0.043;
    ui.frame(0.09);
    assert.deepEqual(sentLevels(ui), [0.014, 0.07, 0.075, 0.08, 0.09]);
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
    for (const rms of [0.06, 0.035, 0.085, 0.05, 0.09]) ui.frame(rms);
    assert.deepEqual(sentLevels(ui), [0.008, 0.06, 0.035, 0.085, 0.05, 0.09]);
  });
};
