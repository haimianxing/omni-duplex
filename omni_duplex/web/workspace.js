"use strict";

// 当前页面持有对话和图片。只把显示偏好写入浏览器存储。
(() => {
  const $ = id => document.getElementById(id);
  const paths = {
    play:"M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM10 8l6 4-6 4Z",
    wave:"M3 10v4M7.5 6v12M12 3v18M16.5 7v10M21 9v6",
    panel:"M5 3.5h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2ZM9 4v16",
    new:"M12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6M17 3a2.47 2.47 0 0 1 3.5 3.5L12 15l-4 1 1-4Z",
    search:"M18 10.5A7.5 7.5 0 1 1 3 10.5a7.5 7.5 0 0 1 15 0Zm-2.1 5.4L21 21",
    image:"M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3ZM3 17l4-4a2 2 0 0 1 3 0l3 3m-1-1 3.8-4a2 2 0 0 1 2.9 0L21 13.5M10.5 8.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z",
    pulse:"M2 12h5l3-8 4 16 3-8h5",
    person:"M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4.5 20a7.6 6 0 0 1 15 0",
    settings:"M10 2h4l.7 2.4 2 .9L19 4.2l2.6 3.5-1.7 2 .2 2.3-.2 2.2 1.7 2.1-2.6 3.5-2.3-1.1-2 .9L14 22h-4l-.7-2.4-2-.9L5 19.8l-2.6-3.5 1.7-2.1L4 12l.1-2.3-1.7-2L5 4.2l2.3 1.1 2-.9ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z",
    down:"m6 9 6 6 6-6", check:"m5 12 4 4L19 6",
    moon:"M20.5 14a8.9 8.9 0 0 1-10.6-10.5A9 9 0 1 0 20.5 14Z",
    sun:"M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5",
    more:"M5 12h.01M12 12h.01M19 12h.01",
    download:"M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3",
    arrowDown:"M12 4v16M5 13l7 7 7-7",arrow:"M12 20V4m-7 7 7-7 7 7",
    square:"M6 5h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z",
    mic:"M15.5 6a3.5 3.5 0 0 0-7 0v6a3.5 3.5 0 0 0 7 0ZM5 11v1a7 7 0 0 0 14 0v-1M12 19v3",
    muted:"m3 3 18 18M8.5 8.5V12a3.5 3.5 0 0 0 5.5 2.9M10 3a3.5 3.5 0 0 1 5.5 3v4.5M5 11v1a7 7 0 0 0 11.7 5.2M19 11v1q0 1-.25 1.8M12 19v3",
    hangup:"M2 14q0-6 10-6t10 6v1a1 1 0 0 1-1 1h-3.5a1.5 1.5 0 0 1-1.5-1.5V13q-4-2-8 0v1.5A1.5 1.5 0 0 1 6.5 16H3a1 1 0 0 1-1-1Z",
    plus:"M12 4v16M4 12h16", close:"M6 6l12 12M6 18 18 6",
    pen:"m3 21 1-5L16.8 3.2a2.83 2.83 0 0 1 4 4L8 20ZM14.5 5.5l4 4M4 16l4 4",
    bulb:"M9 17c0-3-4-3.6-4-8a7 7 0 1 1 14 0c0 4.4-4 5-4 8Zm1 4h4m-2-4v-5m-2-2 2 2 2-2",
    code:"M6 6 1 12l5 6M18 6l5 6-5 6M14 4l-4 16",
    copy:"M9 8h10a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM4 15a2 2 0 0 1-1-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2",
  };
  function icon(node, name, title) {
    if (title) { node.title = title; node.setAttribute("aria-label", title); }
    if (node.dataset.icon === name && node.firstElementChild) return;
    node.dataset.icon = name;
    const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("viewBox","0 0 24 24");
    svg.setAttribute("aria-hidden","true");
    const path = document.createElementNS(svg.namespaceURI,"path");
    path.setAttribute("d", paths[name]);
    if (name === "more") path.setAttribute("stroke-width","3.3");
    svg.append(path);
    node.replaceChildren(svg);
  }
  document.querySelectorAll("[data-icon]").forEach(node => icon(node,node.dataset.icon));
  const make = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const main = $("main"), input = $("text"), scroll = $("conversation");
  const dialog = $("dialog"), viewer = $("viewer");
  const small = matchMedia("(max-width:820px)"), dark = matchMedia("(prefers-color-scheme: dark)");
  const body = document.body;
  let toastID, frame, sizedValue, following = true;
  function toast(text) {
    clearTimeout(toastID);
    $("toast").textContent = text;
    $("toast").hidden = false;
    toastID = setTimeout(() => { $("toast").hidden = true; }, 4000);
  }
  function preview(image) {
    $("photo").src = image.url;
    $("photo").alt = image.name;
    viewer.showModal();
  }
  const files = new window.OmniAttachments({
    input:$("file"), tray:$("tray"), dropZone:main, pasteTarget:input,
    onChange:sync, onError:toast, onPreview:preview,
  });
  function tile(image) {
    const button = make("button"), thumb = make("img");
    button.setAttribute("aria-label","预览图片 " + image.name);
    thumb.src = image.url;
    thumb.alt = image.name;
    thumb.loading = "lazy";
    button.append(thumb);
    button.onclick = () => preview(image);
    return button;
  }
  const fresh = () => ({ rows:[], draft:"", pictures:[], title:"新对话" });
  let current = fresh();
  const threads = [current];
  function titleOf(thread) {
    const first = thread.rows.find(r => r.role === "user" && (r.hasText || r.images?.length));
    const title = first?.hasText ? first.text : first?.images?.length ? "图片对话" : thread.draft || "语音对话";
    return title.replace(/\s+/g, " ").trim().slice(0, 48);
  }
  function list(container, query = "") {
    const matches = threads.filter(t => (t.rows.length || t.draft || t.pictures.length) &&
      (!query || t.title.toLowerCase().includes(query) || t.rows.some(r=>r.hasText && r.text.toLowerCase().includes(query))));
    container.replaceChildren();
    if (!matches.length) {
      container.append(make("p",query ? "没有找到匹配的对话" : "暂无对话记录", "subtle"));
      return;
    }
    for (const t of matches) {
      const item = make("button",t.title);
      item.title = t.title;
      item.setAttribute("aria-current",String(t===current));
      item.onclick = () => choose(t);
      container.append(item);
    }
  }
  function updateList() {
    current.title = titleOf(current);
    list($("recents"));
  }
  function choose(thread) {
    if (files.busy) return toast("图片处理完成后即可切换对话。");
    dialog.close();
    if (small.matches) sidebar(false);
    if (thread !== current) {
      currentSession?.close();
      current.draft = input.value;
      current.pictures = files.images;
      current.title = titleOf(current);
      if (!current.rows.length && !current.draft && !current.pictures.length) threads.splice(threads.indexOf(current),1);
      current = thread;
      if (!threads.includes(thread)) threads.unshift(thread);
      input.value = thread.draft;
      files.restore(thread.pictures);
      thread.draft = "";
      thread.pictures = [];
      $("chat").replaceChildren(...thread.rows.map(r=>r.box));
      $("trace").textContent = "还没有通话记录";
      following = true;
      updateList();
      sync();
    }
    if (!small.matches) input.focus();
  }
  // 重新打开会话时只重放当前线程的最近完整消息，不把状态提示当成对话。
  function history() {
    let chars = 0;
    const items = [];
    for (const row of current.rows.slice().reverse()) {
      if (items.length >= 12) break;
      if (row.role === "system" || row.partial || (!row.hasText && !row.images?.length)) continue;
      const content = imageParts(row.images || []);
      if (row.hasText) {
        chars += row.text.length;
        if (chars > 12000) break;
        content.push({type:row.role==="assistant"?"output_text":"input_text", text:row.text});
      }
      items.unshift({type:"message", role:row.role, content});
    }
    return items;
  }
  function message(row) {
    const isNew = !row.owner;
    if (isNew) {
      row.owner = current;
      current.rows.push(row);
      if (row.role==="user") following = true;
      if (threads[0] !== current) {
        threads.splice(threads.indexOf(current),1);
        threads.unshift(current);
      }
    }
    row.label.classList.toggle("local",row.label.textContent.includes("本机转写"));
    if (row.images?.length && !row.tiles) {
      row.tiles = make("div","","message-images");
      row.tiles.append(...row.images.map(tile));
      row.body.before(row.tiles);
    }
    if (row.role==="assistant" && row.hasText && !row.partial) {
      row.body.classList.add("rich");
      window.OmniMarkdown.render(row.body,row.text);
      if (!row.tools) {
        row.tools = make("div","","msg-tools");
        const copy = make("button","","icon");
        icon(copy,"copy","复制回复");
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(row.text);
            icon(copy,"check","已复制");
            setTimeout(()=>icon(copy,"copy","复制回复"),1600);
          } catch { toast("无法访问剪贴板，请选择文字后复制。"); }
        };
        row.tools.append(copy);
        row.box.append(row.tools);
      }
    }
    // 已切走的会话可能仍收到字幕超时回调，不能把旧行插入当前对话。
    if (row.owner !== current) return;
    if (isNew || row.role==="user") updateList();
    sync();
  }
  function sync() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const s = currentSession;
      const connecting = !!s && !s.ready;
      const voice = !!(s?.voice || s?.requesting);
      const draft = !!(input.value.trim() || files.images.length);
      const visual = !!(files.images.length && !input.value.trim());
      const busy = !!(s?.active || s?.waiting || s?.playback?.sources.size || s?.playback?.utterance);
      body.classList.toggle("empty", !current.rows.length);
      body.classList.toggle("has-draft",draft);
      body.classList.toggle("connected",!!s?.ready);
      body.classList.toggle("in-call",!!s?.stream && !s.muted);
      $("connection").textContent = connecting ? "正在连接" : s?.ready ? "模型已连接" : "发送消息时连接";
      $("call").hidden = !voice;
      $("stop").disabled = !s;
      $("mute").hidden = !s?.stream;
      icon($("mute"),s?.muted ? "muted":"mic",s?.muted?"取消静音":"静音");
      $("mute").setAttribute("aria-pressed",String(!!s?.muted));
      $("start").hidden = !!((s?.stream || s?.requesting) && !visual);
      $("start").disabled = connecting || files.busy || !!s?.requesting || !!s?.waiting?.manual || (visual && !!s?.muted);
      $("voice-label").textContent = visual ? "配图说话" : s?.stream ? "通话中" : "语音对话";
      $("start").title = visual ? "把图片发给模型，接着说出问题" : "开始语音对话，可随时打断";
      $("start").setAttribute("aria-label",visual?"配图说话":"开始对话");
      $("send").hidden = !draft;
      $("send").disabled = !draft || files.busy || connecting || !!s?.waiting?.manual;
      $("add").disabled = files.busy;
      $("cancel").hidden = !busy && !(connecting && !voice);
      $("thinking").hidden = !(s?.waiting || (s?.active && !s.active.message && !s.active.hasAudio));
      input.placeholder = visual ? "对图片提问，或直接发送" : voice ? "也可以输入文字…" : "输入消息，或将图片拖到这里";
      if (connecting && !voice) input.placeholder = "正在连接…";
      if (sizedValue !== input.value) {
        input.style.height = "auto";
        input.style.height = input.scrollHeight + "px";
        sizedValue = input.value;
      }
      if (following) scroll.scrollTop = scroll.scrollHeight;
      $("bottom").hidden = following || !current.rows.length;
    });
  }
  window.OmniUI = { files, toast, sync, history, message, enterSend:()=>$("enter-send").checked };
  scroll.addEventListener("scroll",()=>{
    following = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 62;
    $("bottom").hidden = following;
  },{passive:true});
  $("bottom").onclick=()=>{ following=true; sync(); };
  $("add").onclick=$("analyze").onclick=()=>files.open();
  input.addEventListener("input",sync);
  window.addEventListener("resize",()=>{ sizedValue=undefined; sync(); });
  document.querySelectorAll("[data-prompt]").forEach(button => {
    button.onclick=()=>{
      if (!input.value.trim()) input.value=button.dataset.prompt;
      input.focus();
      input.setSelectionRange(input.value.length,input.value.length);
      sync();
    };
  });
  $("mute").onclick=()=>{
    const s=currentSession;
    if (!s?.stream) return;
    s.muted=!s.muted;
    for (const track of s.stream.getAudioTracks()) track.enabled=!s.muted;
    if (s.muted) {
      s.captureGate=null;
      s.turns.abandon();
      s.send({type:"input_audio_buffer.clear"});
      $("meter").style.width="0";
    }
    statusNode.textContent=s.muted?"麦克风已静音":"正在听";
    s.trace(statusNode.textContent);
    sync();
  };
  $("cancel").onclick=()=>{
    const s=currentSession;
    if (!s) return;
    if (s.waiting || !s.ready) s.close();
    else {
      s.interrupt();
      statusNode.textContent=s.muted?"麦克风已静音":s.stream?"正在听":"已停止";
    }
    sync();
  };
  function sidebar(show) {
    body.classList.toggle("show-side", small.matches && show);
    if (!small.matches) body.classList.toggle("folded",!show);
    main.inert=small.matches && show;
  }
  $("fold").onclick=()=>sidebar(false);
  $("unfold").onclick=()=>sidebar(true);
  $("backdrop").onclick=()=>sidebar(false);
  small.addEventListener("change",()=>sidebar(!small.matches));
  function closeMenus() {
    for (const id of ["more","model"]) {
      $(id).setAttribute("aria-expanded","false");
      $($(id).getAttribute("aria-controls")).hidden=true;
    }
  }
  for (const id of ["more","model"]) {
    $(id).onclick=()=>{
      const box=$($(id).getAttribute("aria-controls")), open=box.hidden;
      closeMenus();
      box.hidden=!open;
      $(id).setAttribute("aria-expanded",String(open));
    };
  }
  document.addEventListener("click",event=>{
    if (!event.target.closest("#more,#model,.popover")) closeMenus();
  });
  function show(panel,title) {
    closeMenus();
    if (small.matches) sidebar(false);
    $("dialog-title").textContent=title;
    dialog.querySelectorAll("section").forEach(node=>{ node.hidden=node.id!==panel; });
    dialog.showModal();
    if (panel==="details") $("trace").scrollTop=$("trace").scrollHeight;
  }
  function search() {
    $("query").value="";
    list($("results"));
    show("search-panel","搜索对话");
    $("query").focus();
  }
  $("query").oninput=()=>list($("results"),$("query").value.trim().toLowerCase());
  $("find").onclick=search;
  $("library").onclick=()=>{
    const images = threads.flatMap(t=>t.rows.flatMap(r=>r.images || []));
    $("gallery").replaceChildren(...images.map(tile));
    if (!images.length) $("gallery").append(make("p","你在当前页面发过的图片会显示在这里。"));
    show("gallery","我的图片");
  };
  $("diagnostics").onclick=$("open-trace").onclick=()=>show("details","通话诊断");
  $("settings").onclick=$("open-settings").onclick=()=>show("preferences","偏好设置");
  const video=$("demo-video");
  $("open-demo").onclick=()=>{
    $("demo-error").hidden=true;
    if (!video.src) {
      video.poster="/demo/preview.png";
      $("demo-captions").src="/demo/walkthrough.zh.vtt";
      video.src="/demo/walkthrough.mp4";
      $("demo-image").src="/demo/checkout-incident.png";
    }
    // 打开演示不会申请模型连接，正在通话时默认静音以免外放被麦克风收回。
    video.muted=!!currentSession?.stream;
    show("demo","看图提问与语音打断");
  };
  dialog.onclose=()=>{ if (video.src) video.pause(); };
  $("try-demo").onclick=async()=>{
    const button=$("try-demo"), owner=current;
    if (button.disabled) return;
    button.disabled=true;
    try {
      if (files.busy || files.images.length>=3) throw new Error("请先等图片处理完毕，并留出一个附件位置。");
      const r=await fetch("/demo/checkout-incident.png",{redirect:"error"});
      if (!r.ok) throw new Error();
      const blob=await r.blob();
      if (!dialog.open || current!==owner || $("demo").hidden) return;
      await files.add([new File([blob],"结账链路发布监控.png",{type:"image/png"})]);
      if (dialog.open && current===owner) {
        dialog.close();
        input.focus();
      }
    } catch (error) {
      $("demo-error").textContent=error.message?.startsWith("请先") ? error.message : "示例图暂时无法加载，请稍后再试。";
      $("demo-error").hidden=false;
    } finally { button.disabled=false; }
  };
  $("new").onclick=()=>choose(fresh());
  $("dismiss").onclick=()=>dialog.close();
  $("close-viewer").onclick=()=>viewer.close();
  viewer.onclose=()=>{ $("photo").removeAttribute("src"); };
  for (const box of [viewer,dialog]) {
    box.addEventListener("click",event=>{
      const r=box.getBoundingClientRect();
      if (event.target===box && (event.clientX<r.left || event.clientX>r.right || event.clientY<r.top || event.clientY>r.bottom)) box.close();
    });
  }
  document.addEventListener("keydown",event=>{
    if (dialog.open || viewer.open) return;
    if (event.key==="Escape") {
      closeMenus();
      if (small.matches) sidebar(false);
      return;
    }
    if (!event.metaKey && !event.ctrlKey) return;
    if (event.key.toLowerCase()==="k") { event.preventDefault(); search(); }
    if (event.shiftKey && event.key.toLowerCase()==="o") { event.preventDefault(); choose(fresh()); }
  });
  $("download").onclick=()=>{
    closeMenus();
    const text=current.rows.filter(r=>r.hasText && r.role!=="system")
      .map(r=>(r.role==="assistant"?"## 助手":"## 你")+"\n\n"+r.text).join("\n\n");
    if (!text) return toast("有对话内容后即可导出。");
    const a=make("a");
    a.href=URL.createObjectURL(new Blob([text],{type:"text/markdown;charset=utf-8"}));
    a.download="OmniDuplex-"+new Date().toISOString().slice(0,10)+".md";
    a.click();
    setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  };
  function preferences() {
    const mode=$("color").value;
    const night=mode==="dark" || (mode==="system" && dark.matches);
    document.documentElement.dataset.theme=night?"dark":"light";
    icon($("theme"),night?"sun":"moon",night?"切换浅色模式":"切换深色模式");
    try {
      localStorage.setItem("omni.color",mode);
      localStorage.setItem("omni.enter",String($("enter-send").checked));
    } catch { /* 禁用站点存储时偏好随页面生效。 */ }
  }
  try {
    $("color").value=localStorage.getItem("omni.color") || "system";
    $("enter-send").checked=localStorage.getItem("omni.enter")!=="false";
  } catch { /* 隐私模式沿用默认值。 */ }
  $("theme").onclick=()=>{
    $("color").value=document.documentElement.dataset.theme==="dark"?"light":"dark";
    preferences();
  };
  $("color").onchange=$("enter-send").onchange=preferences;
  dark.addEventListener("change",preferences);
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) {
    document.querySelectorAll("kbd").forEach(node=>{ node.textContent=node.textContent.replace("⇧ ","Shift ").replace("⌘","Ctrl"); });
  }
  preferences();
  updateList();
  sync();
  if (window.location?.search && new URLSearchParams(window.location.search).get("demo")==="1") {
    $("open-demo").onclick();
  }
})();
