"use strict";
const fs=require('node:fs'), path=require('node:path'), {chromium}=require('playwright');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const first='请对比金丝雀的错误率。';
const second='支付延迟区间是多少？';
const same='请继续说明。';
const speech=i=>[
  {type:'input_audio_buffer.speech_started',item_id:'user-'+i},
  {type:'input_audio_buffer.speech_stopped',item_id:'user-'+i},
  {type:'input_audio_buffer.committed',item_id:'user-'+i},
];
const asr=(i,text,overrides={})=>({type:'conversation.item.input_audio_transcription.completed',item_id:'user-'+i,transcript:text,...overrides});
const answer=i=>[
  {type:'response.created',response:{id:'response-'+i}},
  {type:'response.output_text.done',response_id:'response-'+i,text:i===1?'已收到第一轮。':'已收到第二轮。'},
  {type:'response.done',response:{id:'response-'+i,status:'completed'}},
];
const duplicate={...asr(1,first),event_id:'duplicate-event'};
const cases=[
  {id:'in-order',expected:[first,second],events:[...speech(1),asr(1,first),...answer(1),...speech(2),asr(2,second),...answer(2)]},
  {id:'late-reversed',expected:[first,second],events:[...speech(1),...answer(1),...speech(2),asr(2,second),...answer(2),asr(1,first)]},
  {id:'duplicate-after-next-turn',expected:[first,second],events:[...speech(1),duplicate,...answer(1),...speech(2),asr(2,second),...answer(2),duplicate]},
  {id:'same-words-different-items',expected:[same,same],events:[...speech(1),asr(1,same),...answer(1),...speech(2),asr(2,same),...answer(2)]},
  {id:'late-old-partial-during-next-item',expected:[first,second],events:[
    ...speech(1),asr(1,first),...answer(1),...speech(2),
    {type:'conversation.item.input_audio_transcription.delta',item_id:'user-2',delta:'支付延迟'},
    {type:'conversation.item.input_audio_transcription.delta',item_id:'user-1',delta:'第一轮迟到分片'},
    asr(1,first,{event_id:'late-complete'}),asr(2,second),...answer(2)]},
];
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.OMNI_CHROME_PATH,args:['--mute-audio']});
  const out=[];
  try{
    for(const [type,url] of [['omni','http://127.0.0.1:8765/'],['official','http://127.0.0.1:8768/']]){
      for(const scenario of cases){
        const page=await browser.newPage();
        let mock;
        const errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.addInitScript(()=>{
          navigator.mediaDevices.getUserMedia=async()=>{
            const context=new AudioContext();
            await context.resume();
            return context.createMediaStreamDestination().stream;
          };
        });
        await page.routeWebSocket(/\/ws$|\/v1\/realtime\?/,ws=>{
          mock=ws;
          ws.onMessage(message=>{
            try{
              const e=JSON.parse(message);
              if(e.type==='session.update')ws.send(JSON.stringify({type:'session.updated',session:e.session}));
              if(e.type==='session.close')ws.send(JSON.stringify({type:'session.closed'}));
            }catch{}
          });
          ws.send(JSON.stringify({type:'session.created',session:{id:'mock-replay'}}));
        });
        await page.goto(url);
        await page.locator(type==='official'?'#callButton':'#start').click();
        await page.waitForFunction((type)=>document.querySelector(type==='official'?'#connectionState':'#status').textContent.includes(type==='official'?'Connected':'正在听'),type,{timeout:4000});
        for(const e of scenario.events){
          mock.send(JSON.stringify(e));
          await delay(26);
        }
        await delay(220);
        const seen=await page.locator(type==='official'?'#conversation .turn-user .turn-text':'#chat .msg.user .body[data-has-text="true"]').allTextContents();
        const pass=JSON.stringify(seen)===JSON.stringify(scenario.expected);
        out.push({system:type,case:scenario.id,expected:scenario.expected,seen,pass,errors});
        console.log(type,scenario.id,pass,JSON.stringify(seen));
        await page.close();
      }
    }
  }finally{await browser.close()}
  const dir=process.env.OMNI_BENCH_DIR||__dirname;
  fs.writeFileSync(path.join(dir,'caption-replay-results.json'),JSON.stringify(out,null,2)+'\n');
})().catch(e=>{console.error(e);process.exitCode=1});
