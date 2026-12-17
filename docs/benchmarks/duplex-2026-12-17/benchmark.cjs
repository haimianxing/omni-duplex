"use strict";
const fs=require('node:fs'), path=require('node:path'), {chromium}=require('playwright');
const { createHash }=require('node:crypto');
const root=process.env.OMNI_BENCH_DIR || __dirname;
const fixtures=path.join(root,'fixtures');
const corpus=JSON.parse(fs.readFileSync(path.join(fixtures,'index.json'),'utf8'));
const extension=process.env.OMNI_BENCH_EXTENSION==='1';
const sharedCases=['silence','click','noise','feedback'];
const followupCases=['right','right_tw','mm_tw','feedback'];
const cases=extension?followupCases:sharedCases;
const targetPort=process.env.OMNI_BENCH_PORT||'8765';
if (!/^\d{4,5}$/.test(targetPort) || Number(targetPort)>65535) throw Error('Invalid benchmark loopback port');
const systems={omni:'http://127.0.0.1:'+targetPort,official:'http://127.0.0.1:8768'};
const output=process.argv[2] || 'runs.jsonl';
const pilot=process.argv.includes('--pilot');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const speech=n=>{
  const standard=path.join(fixtures,n+'.wav');
  const followup=path.join(root,'followup-fixtures',n+'.wav');
  return fs.readFileSync(fs.existsSync(standard)?standard:followup).toString('base64');
};

function attachProbe() {
  const probe={events:[],controls:[],samples:[],errors:[],out:[],inputs:{},readyAt:null,session:null};
  window.bench=probe;
  let currentSocket=null, audioContext, inputTrack;
  const now=()=>performance.now();
  const rowTimes=new WeakMap();
  probe.rowTime=row=>rowTimes.get(row)??null;
  new MutationObserver(entries=>{
    for(const entry of entries)for(const child of entry.addedNodes){
      if(child.nodeType===1&&child.matches('#chat .msg,#conversation .turn')) rowTimes.set(child,now());
    }
  }).observe(document,{childList:true,subtree:true});
  const responseId=e=>e.response_id||e.response?.id||null;
  const inputEvent=e=>/input_audio_transcription|proxy\.(user|input)_transcript/.test(e.type);
  const audioEvent=e=>/^response\.(output_)?audio\.delta$/.test(e.type)&&Boolean(e.delta||e.audio);
  navigator.mediaDevices.getUserMedia=async()=>{
    audioContext=new AudioContext();
    await audioContext.resume();
    inputTrack=audioContext.createMediaStreamDestination();
    return inputTrack.stream;
  };
  probe.inject=async(name,wav,gain=1)=>{
    const buffer=await audioContext.decodeAudioData(Uint8Array.from(atob(wav),c=>c.charCodeAt(0)).buffer);
    if (gain!==1) buffer.getChannelData(0).forEach((x,i,samples)=>{samples[i]=x*gain;});
    const player=audioContext.createBufferSource();
    player.buffer=buffer;
    player.connect(inputTrack);
    const latency=24;
    const start=now()+latency;
    const detail={start,end:start+1000*buffer.duration,duration:1000*buffer.duration};
    probe.inputs[name]=detail;
    player.start(audioContext.currentTime+latency/1000);
    return detail;
  };
  probe.seed=(text,uri)=>{
    currentSocket.send(JSON.stringify({type:'conversation.item.create',item:{type:'message',role:'user',content:[{type:'input_image',image_url:uri},{type:'input_text',text}]}}));
    currentSocket.send(JSON.stringify({type:'response.create'}));
  };

  window.WebSocket=class extends WebSocket {
    constructor(...args) {
      super(...args);currentSocket=this;
      this.addEventListener('message',({data})=>{
        if(typeof data!=='string') return;
        let e;try{e=JSON.parse(data)}catch{return}
        if(e.type==='session.updated'){
          probe.readyAt=now();
          const s=e.session||{};
          probe.session={model:s.model,vad:s.audio?.input?.turn_detection||s.turn_detection,modalities:s.modalities};
        }
        if(e.type==='error'||e.type==='proxy_error'){
          const info={type:e.type,code:e.error?.code||e.code||null,message:(e.error?.message||e.message||'').slice(0,150),t:now()};
          probe.errors.push(info);
        }
        if(audioEvent(e)||inputEvent(e)||
          /^(response\.created|response\.done|input_audio_buffer\.(committed|speech_started|speech_stopped)|conversation\.item\.(created|added)|proxy\.assistant_transcript)$/.test(e.type)){
          const t=now(),audio=audioEvent(e)?String(e.delta||e.audio):null;
          probe.events.push({t,type:e.type,response:responseId(e),item:e.item_id||e.item?.id||null,
                             status:e.response?.status||e.status||null,
                             content:inputEvent(e)?e.transcript||e.text||e.delta||null:null,
                             bytes:audio?Math.floor(audio.length*3/4)-(audio.endsWith('==')?2:audio.endsWith('=')?1:0):0});
        }
      });
    }
    send(raw) {
      if(typeof raw==='string' && raw.includes('session.update')){
        try {
          const e=JSON.parse(raw);
          if (e.type==='session.update' && e.session?.audio?.input?.turn_detection?.type==='server_vad'){
            const s=e.session;
            s.instructions='请用简体中文回答。结合图表和前文。语音回答用自然、完整的短句。';
            s.modalities=['audio','text'];
            s.max_response_output_tokens=80;
            Object.assign(s.audio.input.turn_detection,{threshold:0.5,prefix_padding_ms:300,silence_duration_ms:800,create_response:true,interrupt_response:true});
            s.overlap_policy='barge_in_on_speech';
            raw=JSON.stringify(e);
          }
        } catch {}
      }
      return super.send(raw);
    }
  };
  const workletTypes=new WeakMap();
  const origWorklet=window.AudioWorkletNode;
  window.AudioWorkletNode=class extends origWorklet {
    constructor(context,name,options) {
      super(context,name,options);
      if(name!=='fullduplex-pcm-playback')return;
      workletTypes.set(this,name);
      const post=this.port.postMessage;
      this.port.postMessage=function(message,...args) {
        if(message?.type==='clear') probe.controls.push({kind:'worklet-clear',t:now()});
        return post.call(this,message,...args);
      };
    }
  };
  const tracked=new WeakMap(), groups=new Map(), connect=AudioNode.prototype.connect;
  const stop=AudioBufferSourceNode.prototype.stop;
  AudioNode.prototype.connect=function(target,...args) {
    const result=connect.call(this,target,...args);
    const isSpeaker = target===this.context.destination && (this instanceof AudioBufferSourceNode || workletTypes.has(this));
    if(isSpeaker&&!tracked.has(this)) {
      let g=groups.get(this.context);
      if(!g){
        const node=this.context.createAnalyser(); node.fftSize=256;
        g={node,data:new Float32Array(256),ctx:this.context};
        groups.set(this.context,g);
      }
      connect.call(this,g.node); tracked.set(this,true);
    }
    return result;
  };
  AudioBufferSourceNode.prototype.stop=function(...args) {
    if(tracked.has(this)) probe.controls.push({kind:'source-stop',t:now()});
    return stop.apply(this,args);
  };
  window.setInterval(()=>{
    if(!groups.size) return;
    let peak=0;
    for(const g of groups.values()){
      if(g.ctx.state!=='running')continue;
      g.node.getFloatTimeDomainData(g.data);
      for(const n of g.data)peak=Math.max(peak,Math.abs(n));
    }
    const t=now();
    probe.samples.push([Math.round(t*10)/10,Math.round(peak*10000)/10000]);
  },8);
}
async function readProbe(page,system) {
  return page.evaluate(system=>{
    const p=window.bench, official=system==='official';
    const utterances=Array.from(document.querySelectorAll(official?'#conversation .turn':'#chat .msg')).map(row=>{
      const text=row.querySelector(official?'.turn-text':'.body');
      const role=row.classList.contains(official?'turn-user':'user')?'user':row.classList.contains(official?'turn-assistant':'assistant')?'assistant':'system';
      return {role,t:p.rowTime(row),text:text?.textContent?.trim()||'',actual:official?!!text?.textContent?.trim():text?.dataset.hasText==='true'};
    });
    return {events:p.events,controls:p.controls,samples:p.samples,inputs:p.inputs,errors:p.errors,session:p.session,rows:utterances};
  },system);
}
async function waitSound(page,t,timeout=22000) {
  try {
    const h=await page.waitForFunction(t=>window.bench.samples.find(([x,y])=>x>t && y>.012)?.[0]||null,t,{timeout});
    return await h.jsonValue();
  } catch {return null;}
}
async function idle(){
  const res=await fetch(systems.omni+'/healthz',{signal:AbortSignal.timeout(3000)});
  if(!res.ok||(await res.json()).active_session)throw Error('本机代理已有通话，停止跑批');
}
async function one(browser,system,spec,negative,pair) {
  await idle();
  const page=await browser.newPage({viewport:{width:1366,height:900},locale:'zh-CN'});
  const browserErrors=[];
  page.on('pageerror',e=>browserErrors.push(e.message.slice(0,110)));
  await page.addInitScript(attachProbe);
  await page.goto(systems[system],{timeout:10000});
  const asset=await page.request.get(systems[system]+(system==='omni'?'/realtime.js':'/static/app.js'));
  if (!asset.ok()) throw Error('Cannot read the benchmarked client script');
  const clientSha256=createHash('sha256').update(await asset.body()).digest('hex');
  const record={system,pair,case:spec.id,negative,browserErrors,clientSha256};
  try {
    await page.locator(system==='official'?'#callButton':'#start').click({timeout:6000});
    await page.waitForFunction(()=>window.bench.readyAt && typeof window.bench.inject==='function',null,{timeout:15500});
    await wait(420);
    record.seedT=await page.evaluate(({text,image})=>{window.bench.seed(text,image);return performance.now();},
      {text:spec.text,image:'data:image/png;base64,'+fs.readFileSync(path.join(fixtures,spec.image)).toString('base64')});
    record.seedSound=await waitSound(page,record.seedT,18000);
    // 让图文轮播完，避免把正常语音首轮计成一次插话。
    if(record.seedSound){
      await page.waitForFunction(seed=>{
        const p=window.bench;
        const first=p.events.find(e=>e.bytes>0&&e.t>seed);
        if(!first)return false;
        const done=p.events.some(e=>e.type==='response.done'&&e.response===first.response);
        // Long internal PCM pauses can be silent for hundreds of milliseconds.
        // Wait for the seeded response's sample duration and a quiet tail.
        const packets=p.events.filter(e=>e.bytes&&e.response===first.response);
        const audioMs=packets.reduce((total,event)=>total+event.bytes/48,0);
        const firstSignal=p.samples.find(([x,y])=>x>=first.t&&y>.012)?.[0];
        const last=p.samples.filter(([x,y])=>x>seed&&y>.012).at(-1)?.[0]||0;
        return done&&firstSignal&&performance.now()>=firstSignal+audioMs
          &&last&&performance.now()-last>455;
      },record.seedT,{timeout:30000});
    }
    const start=await page.evaluate(wav=>window.bench.inject('first',wav),speech(spec.id+'-first'));
    record.firstSound=await waitSound(page,start.end-120,22000);
    if(record.firstSound){
      await wait(180);
      const gap=await page.evaluate(wav=>window.bench.inject('negative',wav),speech(negative));
      // 在肯定插话前留出完整的非打断刺激窗口。
      await wait(Math.max(0,gap.duration+730));
      const secondName=extension?(pair%2?'soft':'preface'):spec.id+'-second';
      const secondGain=extension&&secondName==='soft'?0.55:1;
      record.secondName=secondName;
      const second=await page.evaluate(([wav,gain])=>window.bench.inject('second',wav,gain),[speech(secondName),secondGain]);
      record.secondSound=await waitSound(page,second.end-120,20000);
      if(record.secondSound){
        await page.waitForFunction(t=>{
          const p=window.bench,a=p.events.find(e=>e.t>t && e.bytes>0);
          return a&&p.events.some(e=>e.response===a.response&&e.type==='response.done');
        },second.end-120,{timeout:14000}).catch(()=>{});
        await wait(650);
      }
    }
    Object.assign(record,await readProbe(page,system));
  }catch(e){
    record.failure=e.message.split('\n')[0];
    Object.assign(record,await readProbe(page,system).catch(()=>({})));
  }finally{
    // 走正常结束路径释放上游单槽位。
    const stopButton=page.locator(system==='official'?'#callButton':'#stop');
    if(await stopButton.isVisible().catch(()=>false)&&await stopButton.isEnabled().catch(()=>false)) {
      await stopButton.click({timeout:1000}).catch(()=>{});
      await wait(480);
    }
    await page.close();
  }
  fs.appendFileSync(path.join(root,output),JSON.stringify(record)+'\n');
  const marks=record.inputs||{};
  const out={system,pair,case:spec.id,negative,seed:!!record.seedSound,first:!!record.firstSound,second:!!record.secondSound,
    stop:marks.second&&record.controls?.find(c=>c.t>=marks.second.start)?.t-marks.second?.start,rows:record.rows?.map(r=>r.role+':'+r.text.slice(0,28)),
    errors:record.errors?.map(e=>e.code||e.type),failure:record.failure};
  console.log(JSON.stringify(out));
  return record;
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.OMNI_CHROME_PATH,
  args:['--mute-audio','--disable-background-networking','--disable-background-timer-throttling','--disable-renderer-backgrounding']});
  try {
    const requested=process.env.OMNI_BENCH_PAIRS;
    const indices=requested?requested.split(',').map(value=>Number(value)-1):Array.from({length:pilot?1:8},(_,i)=>i);
    if(indices.some(i=>!Number.isInteger(i)||i<0||i>7))throw Error('OMNI_BENCH_PAIRS 只能是 1-8 的编号列表');
    for(const i of indices){
      const order=Math.floor(i/2)%2===0?['omni','official']:['official','omni'];
      const selected=process.env.OMNI_BENCH_SYSTEMS?.split(',')||order;
      if (selected.some(system=>!(system in systems))) throw Error('Unknown system');
      const targets=order.filter(system=>selected.includes(system));
      for(const sys of targets) {
        const rec=await one(browser,sys,corpus[extension?1:i%2],cases[extension?i%cases.length:(Math.floor(i/2)+i%2)%cases.length],i+1);
        if(!rec.session)throw Error(sys+' 在同后端没有建立可测的会话');
        if(pilot) {
          if(!rec.firstSound||!rec.secondSound)throw Error(sys+' 探路试验未跑通两段语音');
        }
        await wait(1000);
      }
    }
  }finally{await browser.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1;});
