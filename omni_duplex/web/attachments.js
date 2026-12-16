"use strict";

(() => {
  const MAX_COUNT = 3;
  const MAX_FILE = 12 * 1024 ** 2;
  // 额外预留 JPEG 的 data URL 前缀及 Base64 填充。三张图片合计最多 3 MiB。
  const MAX_JPEG = Math.floor((1024 ** 2 - 32) * 3 / 4);
  const signatures = {
    "image/jpeg": [255, 216, 255],
    "image/png": [137, 80, 78, 71, 13, 10, 26, 10],
    "image/webp": [82, 73, 70, 70, null, null, null, null, 87, 69, 66, 80],
  };
  const typeError = "请选择 JPEG、PNG 或 WebP 格式的图片。";
  const countError = "每次最多添加 3 张图片。";

  class AttachmentError extends Error {}

  async function decode(file) {
    const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (!signatures[file.type].every((byte, i) => byte === null || header[i] === byte)) {
      throw new AttachmentError(typeError);
    }
    if (typeof createImageBitmap === "function") return createImageBitmap(file);

    const img = new Image();
    const url = URL.createObjectURL(file);
    try {
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function toURL(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reader.onabort = () => reject(new Error());
      reader.readAsDataURL(blob);
    });
  }

  async function prepare(file, current) {
    const source = await decode(file);
    try {
      if (!source.width || !source.height || source.width * source.height > 64_000_000) {
        throw new AttachmentError("图片尺寸不受支持，请先缩小图片。");
      }
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      let scale = Math.min(1, 1536 / Math.max(source.width, source.height));
      for (let pass = 0; pass < 4 && current(); pass++) {
        canvas.width = Math.max(1, Math.round(source.width * scale));
        canvas.height = Math.max(1, Math.round(source.height * scale));
        // 重绘可去掉定位等 EXIF 元数据，白底避免透明截图转成黑底。
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", pass ? 0.8 : 0.9));
        if (!blob || blob.type !== "image/jpeg" || !blob.size) throw new Error();
        if (blob.size <= MAX_JPEG) {
          return { name: file.name || "粘贴的图片", url: await toURL(blob),
            width: canvas.width, height: canvas.height };
        }
        scale *= Math.min(0.85, Math.sqrt(MAX_JPEG / blob.size));
      }
      throw new AttachmentError("图片压缩后仍然过大，请先裁剪图片。");
    } finally {
      source.close?.();
    }
  }

  window.OmniAttachments = class OmniAttachments {
    #images = [];
    #pending = 0;
    #generation = 0;
    #queue = Promise.resolve();

    constructor({ input, tray, dropZone, pasteTarget, onPreview, onChange = () => {}, onError = () => {} }) {
      Object.assign(this, { input, tray, pasteTarget, onPreview, onChange, onError });
      tray.hidden = true;
      tray.setAttribute("role", "group");
      tray.setAttribute("aria-label", "待发送图片");
      input.multiple = true;
      input.accept = Object.keys(signatures).join(",");
      input.addEventListener("change", () => {
        const files = Array.from(input.files);
        input.value = "";
        return this.add(files);
      });
      pasteTarget.addEventListener("paste", event => {
        const images = Array.from(event.clipboardData?.files || []).filter(f => f.type.startsWith("image/"));
        if (!images.length) return;
        event.preventDefault();
        return this.add(images);
      });

      const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes("Files");
      let depth = 0;
      dropZone.addEventListener("dragenter", event => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        depth++;
        dropZone.classList.add("dragging");
      });
      dropZone.addEventListener("dragover", event => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      });
      dropZone.addEventListener("dragleave", () => {
        depth = Math.max(0, depth - 1);
        if (!depth) dropZone.classList.remove("dragging");
      });
      dropZone.addEventListener("drop", event => {
        depth = 0;
        dropZone.classList.remove("dragging");
        if (!hasFiles(event) && !event.dataTransfer?.files?.length) return;
        event.preventDefault();
        return this.add(event.dataTransfer.files);
      });
    }

    get images() { return this.#images.slice(); }
    get busy() { return this.#pending > 0; }

    open() {
      if (this.#images.length + this.#pending >= MAX_COUNT) return this.onError(countError);
      this.input.click();
    }

    clear() {
      this.restore([]);
    }

    // 仅用于本页切换对话，接收 images 返回的已处理图片快照。
    restore(images) {
      // 上一轮解码即使迟到，也不能把已清空的图片写入新的草稿。
      this.#generation++;
      this.#images = images.slice();
      this.#pending = 0;
      this.#queue = Promise.resolve();
      this.input.value = "";
      this.#render();
    }

    add(files) {
      const generation = this.#generation;
      const current = () => generation === this.#generation;
      const selected = [];
      for (const file of Array.from(files)) {
        if (this.#images.length + this.#pending + selected.length >= MAX_COUNT) {
          this.onError(countError);
          break;
        }
        if (!Object.hasOwn(signatures, file.type)) this.onError(typeError);
        else if (!file.size || file.size > MAX_FILE) this.onError("请选择大小不超过 12 MB 的非空图片。");
        else selected.push(file);
      }
      if (!selected.length) return this.#queue;
      this.#pending += selected.length;
      // 解码按选取顺序串行执行，避免大图同时占用多个原始像素缓冲区。
      this.#queue = this.#queue.then(async () => {
        for (const file of selected) {
          if (!current()) return;
          try {
            const image = await prepare(file, current);
            if (current()) this.#images.push(image);
          } catch (error) {
            if (current()) this.onError(error instanceof AttachmentError
              ? error.message : "无法读取这张图片，请换一张重试。");
          } finally {
            if (current()) {
              this.#pending--;
              this.#render();
            }
          }
        }
      });
      this.#render();
      return this.#queue;
    }

    #render() {
      const { tray } = this;
      tray.hidden = !this.busy && !this.#images.length;
      tray.setAttribute("aria-busy", String(this.busy));
      tray.replaceChildren();
      const buttons = [];
      for (const [i, image] of this.#images.entries()) {
        const tile = document.createElement("div");
        tile.className = "attachment";
        const preview = document.createElement("button");
        preview.className = "attachment-preview";
        preview.type = "button";
        preview.setAttribute("aria-label", "预览图片 " + image.name);
        preview.onclick = () => this.onPreview?.(image);
        const img = document.createElement("img");
        img.alt = image.name;
        img.src = image.url;
        preview.append(img);
        const remove = document.createElement("button");
        remove.className = "attachment-remove";
        remove.type = "button";
        remove.textContent = "×";
        remove.setAttribute("aria-label", "移除图片 " + image.name);
        buttons.push(remove);
        remove.onclick = () => {
          this.#images = this.#images.filter(item => item !== image);
          const next = this.#render();
          (next[i] || next[i - 1] || this.pasteTarget).focus();
        };
        tile.append(preview, remove);
        tray.append(tile);
      }
      if (this.busy) {
        const status = document.createElement("span");
        status.className = "attachment-loading";
        status.setAttribute("role", "status");
        status.textContent = "处理图片中…";
        tray.append(status);
      }
      this.onChange(this.images, this.busy);
      return buttons;
    }
  };
})();
