"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class Element {
  children = [];
  attributes = {};
  className = "";
  constructor(tag) { this.tag = tag; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attributes[key] = value; }
  set textContent(value) { this.replaceChildren(String(value)); }
  get textContent() { return this.children.map(n => typeof n === "string" ? n : n.textContent).join(""); }
  set innerHTML(_) { throw new Error("Never parse model output as HTML"); }
  all(tag) {
    return this.children.flatMap(child => typeof child === "string" ? [] :
      [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
}

function page({ clipboard } = {}) {
  const body = new Element("div");
  const timers = new Set();
  const globals = {
    document: { createElement: tag => new Element(tag) }, navigator: { clipboard }, URL,
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  globals.window = globals;
  const source = fs.readFileSync(path.join(__dirname, "../omni_duplex/web/markdown.js"), "utf8");
  vm.runInNewContext(source, globals, { filename: "markdown.js" });
  return {
    body, render: text => globals.OmniMarkdown.render(body, text),
    expire() { for (const fn of timers) fn(); timers.clear(); },
  };
}

test("paragraphs, line breaks, Chinese and English headings and lists", () => {
  const { body, render } = page();
  render("# 今日计划\r\n\r\n第一句 **重点**\nSecond line with `a < b`\n- 北京\n- London\n3. 检查\n4. Finish\n\n### The end");
  assert.deepEqual(body.children.map(n => n.tag), ["h2", "p", "ul", "ol", "h3"]);
  assert.equal(body.all("strong")[0].textContent, "重点");
  assert.equal(body.all("br").length, 1);
  assert.equal(body.all("code")[0].textContent, "a < b");
  assert.deepEqual(body.all("li").map(n => n.textContent), ["北京", "London", "检查", "Finish"]);
  assert.equal(body.all("ol")[0].start, 3);
  render("替换上一条");
  assert.equal(body.textContent, "替换上一条");
  render("");
  assert.equal(body.children.length, 0);
});

test("only explicit HTTPS links can navigate, no remote images or HTML", () => {
  const { body, render } = page();
  render([
    '<script>alert(1)</script><img src="x" onerror="x">',
    '[文档](https://example.org/wiki/Function_(math))',
    '[http](http://example.com) [unsafe](javascript:alert(1)) [data](data:text/html,x)',
    '[fake](https://trusted.example@other.example) [relative](//example.com)',
    '![私有图片](https://example.org/tracker.png) `[code](https://example.com)`',
  ].join("\n"));
  assert.equal(body.all("script").length + body.all("img").length, 0);
  assert.match(body.textContent, /<script>/);
  const links = body.all("a");
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, "文档");
  assert.equal(links[0].href, "https://example.org/wiki/Function_(math)");
  assert.equal(links[0].target, "_blank");
  assert.match(links[0].rel, /noopener/);
  assert.match(links[0].rel, /noreferrer/);
});

test("tables preserve escaped delimiters, inline code and non-table prose", () => {
  const { body, render } = page();
  render("| 选项 | Value |\n| :--- | ---: |\n| A\\|B | **42** |\n| `a|b` | 0 |\n\n后续内容\nA | B\n--- | ---\n1 | 2\n\nC | D");
  assert.equal(body.all("table").length, 2);
  assert.equal(body.all("table")[0].all("th").length, 2);
  assert.deepEqual(body.all("td").map(n => n.textContent), ["A|B", "42", "a|b", "0", "1", "2"]);
  assert.equal(body.all("strong")[0].textContent, "42");
  assert.equal(body.children.at(-1).textContent, "C | D");
});

test("copy fenced code verbatim with visible success and reset", async () => {
  const copied = [];
  const { body, render, expire } = page({ clipboard: { async writeText(code) { copied.push(code); } } });
  const code = "  if (a < b) {\n\tprint('**加粗**');\n\n  }";
  render("```js\n" + code + "\n```\n**代码后**");
  assert.equal(body.all("pre")[0].textContent, code);
  assert.equal(body.all("strong").length, 1);
  const button = body.all("button")[0];
  assert.equal(button.textContent, "复制代码");
  await button.onclick();
  assert.deepEqual(copied, [code]);
  assert.equal(button.textContent, "已复制");
  expire();
  assert.equal(button.textContent, "复制代码");
});

test("unclosed code at stream end stays inert, failed clipboard never claims success", async () => {
  const { body, render, expire } = page();
  render("~~~html\n  <a href='https://example.org'>hello</a>\n\n");
  assert.equal(body.all("a").length, 0);
  assert.equal(body.all("code")[0].textContent, "  <a href='https://example.org'>hello</a>\n\n");
  const button = body.all("button")[0];
  await button.onclick();
  assert.match(button.textContent, /失败/);
  expire();
  assert.equal(button.textContent, "复制代码");
});

test("unmatched delimiters and malformed table are readable plain text", () => {
  const { body, render } = page();
  render("未完成 **bold [link](https:\n\nA | B | C\n--- | ---\n\n`code");
  assert.equal(body.all("table").length + body.all("a").length + body.all("strong").length, 0);
  assert.match(body.textContent, /\*\*bold/);
  assert.match(body.textContent, /A \| B \| C/);
  assert.match(body.textContent, /`code/);
});
