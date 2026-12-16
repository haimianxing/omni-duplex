const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const script = fs.readFileSync(path.join(__dirname, "../omni_duplex/web/attachments.js"), "utf8");

const signatures = {
  "image/jpeg": [0xff, 0xd8, 0xff, 0xe0],
  "image/png": [137, 80, 78, 71, 13, 10, 26, 10],
  "image/webp": Buffer.from("RIFF1234WEBP"),
};
function picture(name, type = "image/png", options = {}) {
  const data = new Blob([new Uint8Array(signatures[type] || []), new Uint8Array(32)], { type });
  return Object.assign(data, { name, width: 100, height: 50, ...options });
}

class Element {
  children = [];
  attrs = {};
  classes = new Set();
  classList = { add: name => this.classes.add(name), remove: name => this.classes.delete(name) };
  setAttribute(name, value) { this.attrs[name] = String(value); }
  addEventListener(name, listener) { this["on" + name] = listener; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  click() { this.clicked = true; return this.onclick?.(); }
  focus() { this.focused = true; }
  emit(type, fields) {
    const event = { preventDefault() { this.prevented = true; }, ...fields };
    event.done = this["on" + type](event);
    return event;
  }
}

function setup({ bytes = () => 10 } = {}) {
  const input = new Element(), tray = new Element(), dropZone = new Element(), pasteTarget = new Element();
  const errors = [], changes = [], previews = [], closed = [], drawn = [];
  const window = {};
  const document = { createElement(tag) {
    const element = new Element();
    if (tag === "canvas") {
      element.getContext = () => ({
        fillRect() {}, drawImage(source, x, y, w, h) { drawn.push([source.name, w, h]); },
      });
      element.toBlob = (callback, type, quality) =>
        callback(new Blob([new Uint8Array(bytes(quality, element.width))], { type }));
    }
    return element;
  } };
  async function createImageBitmap(file) {
    await file.delay;
    if (file.corrupt) throw new Error("decode failed");
    return { ...file, close() { closed.push(file.name); } };
  }
  class FileReader {
    async readAsDataURL(blob) {
      this.result = "data:" + blob.type + ";base64," + Buffer.from(await blob.arrayBuffer()).toString("base64");
      this.onload();
    }
  }
  vm.runInNewContext(script, { window, document, createImageBitmap, FileReader });
  const controller = new window.OmniAttachments({ input, tray, dropZone, pasteTarget,
    onChange(items, busy) { changes.push([items.length, busy]); },
    onError(message) { errors.push(message); }, onPreview(item) { previews.push(item); } });
  return { controller, input, tray, dropZone, pasteTarget, errors, changes, previews, closed, drawn };
}

test("picker validates dimensions, creates keyboard controls, previews and removes without submitting", async () => {
  const { controller, input, tray, previews, pasteTarget, closed, changes, errors } = setup();
  controller.open();
  assert.ok(input.clicked && input.multiple && input.accept.includes("image/webp"));
  input.files = [picture("图<1>.png", "image/png", { width: 2100, height: 4200 })];
  input.value = "file";
  const selection = input.emit("change");
  assert.equal(controller.busy, true);
  assert.equal(input.value, "");
  await selection.done;
  assert.equal(controller.busy, false);
  assert.deepEqual(changes.at(-1), [1, false]);
  assert.deepEqual(closed, ["图<1>.png"]);
  const [item] = controller.images;
  assert.match(item.url, /^data:image\/jpeg;base64,/);
  assert.deepEqual([item.width, item.height], [768, 1536]);
  const [preview, remove] = tray.children[0].children;
  assert.equal(preview.type, "button");
  assert.equal(remove.type, "button");
  assert.equal(preview.children[0].src, item.url);
  assert.match(remove.attrs["aria-label"], /图<1>/);
  preview.click();
  assert.equal(previews[0], item);
  remove.click();
  assert.ok(tray.hidden && pasteTarget.focused);
  assert.equal(controller.images.length, 0);
  assert.deepEqual(errors, []);
});

test("only image paste and file drags are intercepted, preserving ordinary text", async () => {
  const { controller, pasteTarget, dropZone } = setup();
  assert.ok(!pasteTarget.emit("paste", { clipboardData: { files: [] } }).prevented);
  assert.ok(!dropZone.emit("dragover", { dataTransfer: { types: ["text/plain"] } }).prevented);
  const pasted = pasteTarget.emit("paste", { clipboardData: { files: [picture("a", "image/jpeg")] } });
  assert.ok(pasted.prevented);
  await pasted.done;
  const dataTransfer = { types: ["Files"], files: [picture("b", "image/webp")] };
  dropZone.emit("dragenter", { dataTransfer });
  assert.ok(dropZone.classes.has("dragging"));
  assert.ok(dropZone.emit("dragover", { dataTransfer }).prevented);
  await dropZone.emit("drop", { dataTransfer }).done;
  assert.ok(!dropZone.classes.has("dragging"));
  assert.deepEqual(Array.from(controller.images, i => i.name), ["a", "b"]);
});

test("invalid type, spoofed header, oversized and corrupt files do not poison the next item", async () => {
  const { controller, errors, closed } = setup();
  const big = picture("huge");
  Object.defineProperty(big, "size", { value: 12 * 1024 ** 2 + 1 });
  const fake = Object.assign(new Blob(["<svg>"], { type: "image/png" }), { name: "fake" });
  for (const image of [picture("vector", "image/svg+xml"), fake, big, picture("broken", "image/png", { corrupt: true })]) {
    await controller.add([image]);
  }
  await controller.add([picture("ok")]);
  assert.equal(controller.images.length, 1);
  assert.equal(controller.images[0].name, "ok");
  assert.equal(errors.length, 4);
  assert.deepEqual(closed, ["ok"]);
});

test("overlapping picks reserve only three slots, downscale noisy images within the total wire budget", async () => {
  const { controller, errors, drawn } = setup({ bytes: (q, w) => w >= 1500 ? 900000 : 680000 });
  const file = name => picture(name, "image/jpeg", { width: 3000, height: 2000 });
  await Promise.all([controller.add([file("a"), file("b")]), controller.add([file("c"), file("d")])]);
  assert.match(errors.join(""), /3/);
  assert.deepEqual(Array.from(controller.images, item => item.name), ["a", "b", "c"]);
  assert.ok(controller.images.reduce((n, item) => n + item.url.length, 0) <= 3 * 1024 ** 2);
  assert.equal(drawn[0][1], 1536);
  assert.ok(controller.images.every(item => item.width < 1500));
  assert.ok(!controller.busy);
});

test("clear while decoding invalidates old reads, including queued files, without losing a newer selection", async () => {
  let release;
  const delay = new Promise(resolve => { release = resolve; });
  const { controller, errors } = setup();
  const previous = controller.add([picture("old", "image/png", { delay }), picture("old2")]);
  await new Promise(resolve => setImmediate(resolve));
  controller.clear();
  assert.equal(controller.busy, false);
  await controller.add([picture("new")]);
  release();
  await previous;
  assert.deepEqual(Array.from(controller.images, item => item.name), ["new"]);
  assert.equal(errors.length, 0);
  assert.equal(controller.busy, false);
});

test("dragging over a child does not clear the parent indicator, escaping clears it", () => {
  const { dropZone } = setup();
  const payload = { dataTransfer: { types: ["Files"] } };
  dropZone.emit("dragenter", payload);
  dropZone.emit("dragenter", payload);
  dropZone.emit("dragleave", payload);
  assert.ok(dropZone.classes.has("dragging"));
  dropZone.emit("dragleave", payload);
  assert.ok(!dropZone.classes.has("dragging"));
});

test("limit includes exactly 12 MiB and empty, undecodable or excessive images leave no stale state", async () => {
  const { controller, tray, errors, closed } = setup();
  const file = picture("allowed");
  Object.defineProperty(file, "size", { value: 12 * 1024 ** 2 });
  await controller.add([file]);
  assert.equal(controller.images.length, 1);
  await controller.add([new Blob([], { type: "image/png" }),
    picture("oversized pixels", "image/png", { width: 12000, height: 8000 })]);
  assert.equal(errors.length, 2);
  assert.deepEqual(closed, ["allowed", "oversized pixels"]);
  assert.equal(tray.attrs["aria-busy"], "false");
  const snapshot = controller.images;
  controller.clear();
  assert.equal(snapshot[0].width, 100);
  assert.equal(controller.images.length, 0);
});

test("a failed compression is reported without sending over-budget data or leaking references", async () => {
  const { controller, tray, errors, closed } = setup({ bytes: () => 900000 });
  await controller.add([picture("complex")]);
  assert.equal(controller.images.length, 0);
  assert.equal(controller.busy, false);
  assert.match(errors[0], /压缩/);
  assert.ok(tray.hidden);
  assert.deepEqual(closed, ["complex"]);
});

test("switching chats restores only the corresponding previously processed draft", async () => {
  const {controller,tray}=setup();
  await controller.add([picture("第一段")]);
  const saved=controller.images;
  controller.clear();
  await controller.add([picture("第二段")]);
  controller.restore(saved);
  assert.equal(controller.images.length,1);
  assert.equal(controller.images[0].name,"第一段");
  assert.equal(tray.children[0].children[0].children[0].src,saved[0].url);
  controller.clear();
  assert.equal(saved.length,1);
});
