"use strict";

(() => {
  const heading = /^ {0,3}(#{1,6})\s+(.+)$/;
  const marker = /^\s*(?:[-+*]|(\d{1,9})[.)、])\s+(.+)$/;
  const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;
  const token = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|(!?)\[([^\[\]\n]{1,512})\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function safeLink(label, destination) {
    if (!/^https:\/\//i.test(destination) || /[\\\x00-\x20\x7f\u202a-\u202e\u2066-\u2069]/.test(destination)) return;
    let url;
    try { url = new URL(destination); } catch { return; }
    if (url.protocol !== "https:" || url.username || url.password) return;
    const link = element("a", "", label);
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function inline(parent, source) {
    // 文本片段直接附加为文本节点。模型返回的 HTML、图片和不安全地址均不执行。
    let cursor = 0;
    for (const match of source.matchAll(token)) {
      const [raw, code, bold, image, label, url] = match;
      if (cursor < match.index) parent.append(source.slice(cursor, match.index));
      if (code) parent.append(element("code", "", code));
      else if (bold) {
        const strong = element("strong");
        inline(strong, bold);
        parent.append(strong);
      } else parent.append(image ? raw : safeLink(label, url) || raw);
      cursor = match.index + raw.length;
    }
    if (cursor < source.length) parent.append(source.slice(cursor));
  }

  function codeBlock(language, source) {
    const box = element("div", "md-code");
    const header = element("div", "md-code-head");
    const copy = element("button", "md-copy", "复制代码");
    copy.type = "button";
    copy.setAttribute("aria-live", "polite");
    let reset;
    copy.onclick = async () => {
      if (copy.disabled) return;
      clearTimeout(reset);
      copy.disabled = true;
      try {
        await navigator.clipboard.writeText(source);
        copy.textContent = "已复制";
      } catch {
        copy.textContent = "复制失败，请手动选择";
      } finally {
        copy.disabled = false;
        reset = setTimeout(() => { copy.textContent = "复制代码"; }, 1800);
      }
    };
    header.append(element("span", "", language || "代码"), copy);
    const pre = element("pre");
    pre.append(element("code", "", source));
    box.append(header, pre);
    return box;
  }

  // 表格中的转义竖线与行内代码属于单元格内容。
  function cells(line) {
    if (!line?.includes("|")) return [];
    const values = [""];
    for (const [chunk] of line.trim().matchAll(/`[^`]+`|\\\||\||[^`\\|]+|./gu)) {
      if (chunk === "|") values.push("");
      else values[values.length - 1] += chunk === "\\|" ? "|" : chunk;
    }
    if (!values[0]) values.shift();
    if (!values.at(-1)) values.pop();
    return values.map(value => value.trim());
  }

  function tableAt(lines, start, blocks) {
    if (!lines[start].includes("|") || !lines[start + 1]?.includes("---")) return start;
    const columns = cells(lines[start]);
    const rules = cells(lines[start + 1]);
    if (!columns.length || rules.length !== columns.length || !rules.every(s => /^:?-{3,}:?$/.test(s))) return start;
    const wrapper = element("div", "md-table");
    const table = element("table");
    const head = element("thead");
    const body = element("tbody");
    const addRow = (parent, values) => {
      const row = element("tr");
      values.forEach((text, i) => {
        const cell = element(parent === head ? "th" : "td");
        if (parent === head) cell.scope = "col";
        if (rules[i].endsWith(":")) cell.className = rules[i].startsWith(":") ? "md-center" : "md-right";
        inline(cell, text);
        row.append(cell);
      });
      parent.append(row);
    };
    addRow(head, columns);
    let index = start + 2;
    while (index < lines.length) {
      const values = cells(lines[index]);
      if (values.length !== columns.length) break;
      addRow(body, values);
      index++;
    }
    table.append(head, body);
    wrapper.append(table);
    blocks.push(wrapper);
    return index;
  }

  function render(container, text) {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const blocks = [];
    let paragraph;
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const open = line.match(fence);
      const title = line.match(heading);
      const bullet = line.match(marker);
      if (open) {
        const start = ++i;
        // 只接受与开头同类型、长度相同或更长的结束围栏。
        const end = new RegExp("^ {0,3}" + open[1][0] + "{" + open[1].length + ",}\\s*$");
        while (i < lines.length && !end.test(lines[i])) i++;
        blocks.push(codeBlock(open[2].split(/\s/)[0], lines.slice(start, i).join("\n")));
        i++;
      } else if (title) {
        const node = element("h" + Math.max(2, title[1].length));
        inline(node, title[2]);
        blocks.push(node);
        i++;
      } else if (bullet) {
        const ordered = Boolean(bullet[1]);
        const list = element(ordered ? "ol" : "ul");
        if (ordered) list.start = Number(bullet[1]);
        while (i < lines.length) {
          const item = lines[i].match(marker);
          if (!item || Boolean(item[1]) !== ordered) break;
          const li = element("li");
          inline(li, item[2]);
          list.append(li);
          i++;
        }
        blocks.push(list);
      } else if (!line.trim()) {
        i++;
      } else {
        const afterTable = tableAt(lines, i, blocks);
        if (afterTable === i) {
          if (!paragraph) {
            paragraph = element("p");
            blocks.push(paragraph);
          } else paragraph.append(element("br"));
          inline(paragraph, line);
          i++;
          continue;
        }
        i = afterTable;
      }
      paragraph = null;
    }
    container.replaceChildren(...blocks);
  }

  window.OmniMarkdown = { render };
})();
