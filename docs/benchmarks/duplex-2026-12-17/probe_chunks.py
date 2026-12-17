import argparse, asyncio, base64, json, os, wave
from pathlib import Path
from time import monotonic
import websockets
from omni_duplex.eas_launcher import resolve

BODY="R42 部署后有哪些异常？请先读关键数字，再对比稳定组与同期指标，最后说出排查优先项。"

async def trial(ws_url, token, root, task):
    async with websockets.connect(ws_url,additional_headers={"Authorization":f"Bearer {token}"} if token else None,max_size=64*1024*1024,close_timeout=2,open_timeout=12) as ws:
        async def send(obj):
            await ws.send(json.dumps(obj,ensure_ascii=False))
        audio_model={"type":"audio/pcm","rate":24000}
        await send({"type":"session.update","session":{
            "model":"Qwen3-Omni-30B","modalities":["audio","text"],"max_response_output_tokens":80,
            "instructions":"用中文回答，结合图表，两到三句完整短句。",
            "overlap_policy":"barge_in_on_speech",
            "audio":{"input":{"format":audio_model,"turn_detection":{"type":"server_vad","threshold":0.5,
              "prefix_padding_ms":300,"silence_duration_ms":800,"create_response":True,"interrupt_response":True}},
              "output":{"format":audio_model}}}})
        async def events():
            raw=await ws.recv()
            return json.loads(raw) if isinstance(raw,str) else {"type":"binary","length":len(raw)}
        async with asyncio.timeout(18):
            while True:
                message=await events()
                if message["type"]=="session.updated":break
                if message["type"]=="error":raise RuntimeError("session update rejected "+str(message.get("error",{}).get("code")))
        image=base64.b64encode((root/"checkout.png").read_bytes()).decode()
        prompt=BODY if task=="picture-text" else "请先看这张监控图。我接下来会用语音提问。"
        await send({"type":"conversation.item.create","item":{"type":"message","role":"user","content":[
            {"type":"input_image","image_url":"data:image/png;base64,"+image},{"type":"input_text","text":prompt}]}})
        if task=="picture-text":
            start=monotonic()
            await send({"type":"response.create"})
        else:
            with wave.open(str(root/"checkout-first.wav"),"rb") as source:
                pcm=source.readframes(source.getnframes())
            async def stream_input():
                t=monotonic()
                frames=960
                padding=bytes(2*24000)
                for i in range(0,len(pcm+padding),frames*2):
                    chunk=(pcm+padding)[i:i+frames*2]
                    delay=t+(i+len(chunk))/48000-monotonic()
                    if delay>0:await asyncio.sleep(delay)
                    await send({"type":"input_audio_buffer.append","audio":base64.b64encode(chunk).decode()})
            start=monotonic()+len(pcm)/48000
            sender=asyncio.create_task(stream_input())
        packets=[]; errors=[]; buffer=[]; result={"task":task}
        async def paced_ack():
            last_ms=0
            while True:
                await asyncio.sleep(0.17)
                t=monotonic()
                played=round(sum(max(0,min(t-ready,duration)) for ready,duration,_ in buffer)*1000)
                if buffer and played>last_ms:
                    rid=buffer[-1][2]
                    await send({"type":"playback.ack","response_id":rid,"played_ms":played,"committed_ms":played})
                    last_ms=played
        acknowledger=asyncio.create_task(paced_ack())
        try:
            async with asyncio.timeout(40):
                while True:
                    event=await events()
                    kind=event["type"]
                    if kind in {"response.output_audio.delta","response.audio.delta"}:
                        raw=event.get("delta") or event.get("audio")
                        if raw:
                            at=monotonic()
                            size=len(base64.b64decode(raw))
                            packets.append((round((at-start)*1000,1),size))
                            begin=max(at, buffer[-1][0]+buffer[-1][1]) if buffer else at
                            buffer.append((begin,size/48000,event.get("response_id")))
                    elif kind=="error":
                        code=event.get("error") or {}
                        errors.append(code.get("code") if isinstance(code,dict) else str(code)[:90])
                    elif kind=="response.done":
                        end=round((monotonic()-start)*1000,1)
                        result.update(status=(event.get("response") or {}).get("status"),done_ms=end)
                        break
        except TimeoutError:
            result["status"]="timeout"
        finally:
            acknowledger.cancel()
            await asyncio.gather(acknowledger,return_exceptions=True)
            if task!="picture-text":
                if not sender.done():sender.cancel()
                await asyncio.gather(sender,return_exceptions=True)
            await send({"type":"session.close"})
            await asyncio.sleep(.25)
        result.update(packet_count=len(packets),first_ms=packets[0][0] if packets else None,
                      packet_times_ms=[p[0] for p in packets],packet_bytes=[p[1] for p in packets],errors=errors)
        return result

async def main():
    parser = argparse.ArgumentParser(description="只读测量 Omni Realtime 返回的真实 PCM 分段。")
    parser.add_argument("--eas-service")
    parser.add_argument("--region", default="cn-beijing")
    parser.add_argument("--profile")
    parser.add_argument("--output", type=Path, default=Path("canary-chunks.json"))
    args = parser.parse_args()
    settings=resolve(args.eas_service,args.region,args.profile) if args.eas_service else os.environ
    if not settings.get("OMNI_UPSTREAM_WS"): parser.error("设置 OMNI_UPSTREAM_WS 或 --eas-service。")
    root=Path(__file__).parent/"fixtures"
    out=[]
    for task in ["picture-text","picture-voice","picture-text","picture-voice"]:
        result=await trial(settings["OMNI_UPSTREAM_WS"],settings.get("OMNI_SERVICE_TOKEN"),root,task)
        print(json.dumps(result,ensure_ascii=False),flush=True)
        out.append(result)
        args.output.write_text(json.dumps(out,indent=2)+"\n")
        await asyncio.sleep(1)
if __name__=="__main__":
    asyncio.run(main())
