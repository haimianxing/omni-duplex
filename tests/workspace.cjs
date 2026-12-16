// 只模拟工作区依赖的浏览器接口，不连接模型、不打开麦克风。
const {test} = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const web = path.join(__dirname,"../omni_duplex/web");
const script = fs.readFileSync(path.join(web,"workspace.js"),"utf8");
const html = fs.readFileSync(path.join(web,"realtime.html"),"utf8");

class Node {
  children=[]; attrs={}; value=""; textContent=""; dataset={}; style={}; checked=true;
  classList={
    values:new Set(),
    toggle(name,on) { if (on) this.values.add(name); else this.values.delete(name); },
    add(name) {this.values.add(name);},
    contains(name) {return this.values.has(name);},
  };
  setAttribute(name,val) {this.attrs[name]=val;}
  getAttribute(name) {return this.attrs[name];}
  addEventListener() {}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=nodes;}
  querySelectorAll(){return [];}
  focus(){}
  close(){this.open=false;}
  showModal(){this.open=true;}
}
function workspace(mobile=false){
  const nodes = Object.fromEntries(Array.from(html.matchAll(/\bid="(.*?)"/g),m=>[m[1],new Node()]));
  const body = new Node();
  const document={
    body,documentElement:new Node(),getElementById:id=>nodes[id],createElement:()=>new Node(),
    createElementNS:()=>new Node(),querySelectorAll:()=>[],addEventListener(){},
  };
  const window={addEventListener(){},OmniAttachments:class {
    images=[];
    restore(images){this.images=images.slice();}
  }, OmniMarkdown:{render(node,text){node.textContent=text;}}};
  const context={document, window, matchMedia:q=>({matches:q.includes("max-width") && mobile, addEventListener(){}}),
    currentSession:null,navigator:{platform:"Mac"},requestAnimationFrame:cb=>{cb(); return 0;},
    imageParts:images=>images.map(i=>({type:"input_image",image_url:i.url})), setTimeout, clearTimeout};
  vm.runInNewContext(script,context);
  const ui=window.OmniUI;
  function row(role,text) {
    const r={role,text,hasText:true,partial:false,body:new Node(),box:new Node(),label:new Node()};
    ui.message(r);
    return r;
  }
  return {ui,body,nodes,row,document};
}

test("desktop new chat and history selection keep the current sidebar preference",()=>{
  const {body,nodes,row}=workspace();
  row("user","第一轮");
  nodes.new.onclick();
  assert.equal(body.classList.contains("folded"),false);
  nodes.recents.children[0].onclick();
  assert.equal(body.classList.contains("folded"),false);
  nodes.fold.onclick();
  nodes.new.onclick();
  assert.equal(body.classList.contains("folded"),true);
});
test("mobile new chat closes the drawer and returns control to the composer",()=>{
  const {nodes,body}=workspace(true);
  nodes.unfold.onclick();
  assert.equal(nodes.main.inert,true);
  nodes.new.onclick();
  assert.equal(nodes.main.inert,false);
  assert.equal(body.classList.contains("show-side"),false);
});
test("switching restores independent drafts and late captions never leak across chats",()=>{
  const {ui,nodes,row}=workspace();
  const original=row("user","问题一");
  nodes.text.value="私有草稿";
  ui.files.images=[{url:"data:image/jpeg;base64,abc"}];
  nodes.new.onclick();
  assert.equal(nodes.text.value,"");
  assert.equal(ui.files.images.length,0);
  row("user","问题二");
  original.text="迟到的字幕";
  ui.message(original);
  assert.equal(ui.history().length,1);
  assert.equal(ui.history()[0].content[0].text,"问题二");
  nodes.recents.children.at(-1).onclick();
  assert.equal(nodes.text.value,"私有草稿");
  assert.equal(ui.files.images.length,1);
  assert.equal(ui.history()[0].content[0].text,"迟到的字幕");
});
test("the history window excludes partial replies, diagnostic rows and placeholders",()=>{
  const {ui,row}=workspace();
  for (let i=1;i<=16;i++) row(i%2?"user":"assistant",String(i));
  row("system","错误详情");
  row("user","正在听").hasText=false;
  row("assistant","生成中").partial=true;
  const history=ui.history();
  assert.equal(history.length,12);
  assert.equal(history[0].content[0].text,"5");
  assert.equal(history.at(-1).content[0].text,"16");
});

test("private conversation titles remain in the sidebar, out of tab history",()=>{
  const {nodes,row,document}=workspace();
  const pageTitle=document.title;
  row("user","一条私密内容");
  assert.equal(document.title,pageTitle);
  assert.equal(nodes.recents.children[0].textContent,"一条私密内容");
});

test("opening the local demo does not send a message or discard the current draft, closing pauses playback",()=>{
  const {nodes,ui}=workspace();
  nodes.text.value="保留这条草稿";
  nodes.more.setAttribute("aria-controls","actions");
  nodes.model.setAttribute("aria-controls","model-card");
  let paused=0;
  assert.ok(nodes["open-demo"] && nodes["demo-video"]);
  nodes["demo-video"].pause=()=>paused++;
  nodes["open-demo"].onclick();
  assert.ok(nodes.dialog.open);
  assert.equal(nodes["demo-video"].src,"/demo/walkthrough.mp4");
  assert.equal(nodes["demo-captions"].src,"/demo/walkthrough.zh.vtt");
  assert.equal(nodes.text.value,"保留这条草稿");
  assert.equal(ui.history().length,0);
  nodes.dialog.onclose();
  assert.equal(paused,1);
});
