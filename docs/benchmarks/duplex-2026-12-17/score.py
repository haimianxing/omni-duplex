from collections import Counter, defaultdict
from pathlib import Path
import csv
import json
import math
import re
import statistics
import sys

LEVEL=0.012
PHASES=('first','second')
ROOT=Path(sys.argv[1])
FIXTURES=Path(sys.argv[2]) if len(sys.argv)>2 else ROOT.parent/'fixtures'
CORPUS={r['id']:r for r in json.loads((FIXTURES/'index.json').read_text())}

def norm(text):
    return re.sub(r'[\s，。！？；：,.!?;:、-]','',text).lower()
def has_words(text, words):
    return sum(norm(w) in norm(text) for w in words)>=2
def candidate(records,time):
    return [r for r in records if r['t']>=time]
def phase(run,key):
    p=run.get('inputs',{}).get(key)
    if not p: return {}
    events=run.get('events',[])
    committed=[e for e in events if e['type']=='input_audio_buffer.committed' and p['end']-250<=e['t']<=p['end']+6000]
    if not committed: return {}
    item=committed[0]
    answers=[e for e in events if e['type']=='response.created' and e['t']>=item['t']-20]
    if not answers:return {'commit_ms':item['t']-p['end'],'item':item['item']}
    reply=answers[0]
    packets=[e for e in events if e['bytes'] and e['response']==reply['response']]
    if not packets:return {'commit_ms':item['t']-p['end'],'item':item['item'],'response':reply['response']}
    packet=packets[0]['t']
    sound=next((x for x,y in run['samples'] if x>=packet and y>LEVEL),None)
    return {'commit_ms':item['t']-p['end'],'item':item['item'],'response':reply['response'],
            'n_packets':len(packets),'packet_t':packet,'packet_ms':packet-p['end'],'play_t':sound,
            'play_ms':sound-p['end'] if sound is not None else None,
            'buffer_ms':sound-packet if sound is not None else None,'audio_ms':sum(e['bytes'] for e in packets)/48}

def cap_eval(run, phases):
    spec=CORPUS[run['case']].copy()
    if run.get('secondName') == 'soft':
        spec['secondKeywords'] = ['缓存', '命中率']
    elif run.get('secondName') == 'preface':
        spec['secondKeywords'] = ['支付', '延迟']
    users=[row for row in run.get('rows',[]) if row.get('role')=='user' and row.get('actual')]
    model_events=[e for e in run.get('events',[]) if 'input_audio_transcription.completed' in e['type'] and e.get('content')]
    audit={}
    voice_rows=[]
    for index,row in enumerate(users):
        labels=[key for key in PHASES if has_words(row['text'],spec[key+'Keywords'])]
        voice_rows.append((index,row,labels))
    for key in PHASES:
        p=run.get('inputs',{}).get(key)
        m=phases[key]
        if not p: audit[key]='untested';continue
        exact=[norm(e['content']) for e in model_events if m.get('item') and m['item']==e['item']]
        rows=[(i,row,labels) for i,row,labels in voice_rows if key in labels or norm(row['text']) in exact]
        if not rows:
            audit[key]='missing' if not any(norm(e['content']) in [norm(row['text']) for row in users] for e in model_events if e['item']==m.get('item')) else 'ambiguous'
        elif len(rows)>1: audit[key]='duplicate'
        elif len(rows[0][2])>1: audit[key]='merged'
        else:
            i,row,_=rows[0]
            other='second' if key=='first' else 'first'
            other_rows=[j for j,_,labels in voice_rows if other in labels and j!=i]
            wrong_order=other_rows and (i>min(other_rows) if key=='first' else i<max(other_rows))
            starts_too_early=row.get('t') is not None and row['t'] < p['start']-45
            start_events=[e for e in run['events'] if e['type']=='input_audio_buffer.speech_started' and e['item']==m.get('item')]
            early_vad=key=='second' and any(e['t']<p['start']-45 for e in start_events)
            if wrong_order or (starts_too_early and not early_vad):
                audit[key]='wrong_order'
            elif early_vad:
                # 字幕落在正确的 item；真正问题是 VAD 把前面的附和合并到了这个 item。
                audit[key]='correct_early_onset'
            else:
                audit[key]='correct'
    return audit

def score(run):
    events=run.get('events',[])
    samples=run.get('samples',[])
    controls=run.get('controls',[])
    phases={k:phase(run,k) for k in PHASES}
    inputs=run.get('inputs',{})
    a=phases['first']
    n=inputs.get('negative')
    b=inputs.get('second')
    negative=None
    cut=None
    if n and b and a.get('play_t') is not None and a.get('audio_ms',0)>0:
        # 必须确有旧声播放，且 PCM 还剩余足够时长，排除自然说完。
        play=a['play_t']
        projected=play+a['audio_ms']
        pre=max((y for x,y in samples if n['start']-220<x<n['start']),default=0)
        eligible=pre>LEVEL and projected>=b['start']+250
        if eligible:
            touches=[x['t'] for x in controls if n['start']<=x['t']<b['start']-20]
            neg_starts=[x['t'] for x in events if x['type']=='input_audio_buffer.speech_started'
                      and n['start']<=x['t']<b['start']-20]
            negative={'triggered':bool(touches),'speech_started':bool(neg_starts)}
        alive=max((v for t,v in samples if b['start']-360<=t<b['start']),default=0)>LEVEL
        if projected>b['start']+250 and alive and not (negative and negative['triggered']):
            intervention=[x for x in controls if b['start']-10<=x['t']<=b['start']+2000]
            if not intervention: cut={'success':False}
            else:
                t=intervention[0]['t']
                # 记录控制信号及声道实际稳定归零时刻。后者是定时采样的可观测上界。
                first_quiet=None
                window=[(x,v) for x,v in samples if t<=x<=t+360]
                for i,(x,v) in enumerate(window):
                    if x>t+200:break
                    if not any(y>=x+120 for y,_ in window[i:]):break
                    series=[val for y,val in window[i:] if y<=x+120]
                    if len(series)>=8 and max(series)<LEVEL:
                        first_quiet=x
                        break
                speech_started=next((e['t'] for e in events if e['type']=='input_audio_buffer.speech_started'
                                  and b['start']-45<=e['t']<=b['end']),None)
                cut={'success':first_quiet is not None,'control_ms':t-b['start'],
                     'server_started_ms':speech_started-b['start'] if speech_started else None,
                     'quiet_ms':first_quiet-b['start'] if first_quiet is not None else None,
                     'tail_peak':max((v for x,v in window if t+120<=x<=t+250),default=None)}
    captions=cap_eval(run,phases)
    seed_text=next((r['text'] for r in run.get('rows',[]) if r['role']=='assistant' and r['actual']
                    and r.get('t') is not None and run.get('seedT',0)<=r['t']<inputs.get('first',{}).get('start',0)), '')
    if not seed_text:
        seed_accuracy='missing'
    elif run['case']=='checkout':
        seed_accuracy='correct' if re.search(r'10[:时]0?8',seed_text) and ('14.8' in seed_text or '14点8' in seed_text) and ('0.3' in seed_text or '0点3' in seed_text) else 'wrong'
    else:
        seed_accuracy='correct' if '库存层' in seed_text or 'inventory' in seed_text.lower() else 'wrong'
    return {'pair':run['pair'],'system':run['system'],'case':run['case'],'negative_type':run['negative'],
            'first':phases['first'],'second':phases['second'],'cut':cut,'negative':negative,'captions':captions,
            'seed_played':bool(run.get('seedSound')),'seed_accuracy':seed_accuracy,'seed_text':seed_text,'errors':len(run.get('errors',[]))+len(run.get('browserErrors',[])),
            'failure':run.get('failure')}

def describe(values):
    arr=sorted(x for x in values if x is not None)
    if not arr: return None
    return {'n':len(arr),'p50':round(statistics.median(arr),1),'p95':round(arr[math.ceil(.95*len(arr))-1],1),
            'min':round(arr[0],1),'max':round(arr[-1],1)}

def summarize(rows):
    summary={}
    for system in ['omni','official']:
        group=[r for r in rows if r['system']==system]
        turns=[r[p] for r in group for p in PHASES]
        controls=[r['cut'] for r in group if r['cut'] is not None]
        negative=[r for r in group if r['negative'] is not None]
        subs=Counter(v for r in group for v in r['captions'].values())
        summary[system]={
            'sessions':len(group),'seed_played':sum(r['seed_played'] for r in group),
            'image_answer_states':dict(Counter(r['seed_accuracy'] for r in group)),
            'errors':sum(r['errors'] for r in group),'attempted_speech_turns':sum(2-sum(v=='untested' for v in r['captions'].values()) for r in group),
            'commit_ms':describe([v.get('commit_ms') for v in turns]),'first_packet_ms':describe([v.get('packet_ms') for v in turns]),
            'first_play_ms':describe([v.get('play_ms') for v in turns]),'receive_to_play_ms':describe([v.get('buffer_ms') for v in turns]),
            'packets':dict(Counter(t.get('n_packets') for t in turns if t.get('n_packets'))),
            'interruption':[sum(c['success'] for c in controls),len(controls)],
            'cut_control_ms':describe([c.get('control_ms') for c in controls]),
            'cut_quiet_ms':describe([c.get('quiet_ms') for c in controls]),
            'server_speech_started_ms':describe([c.get('server_started_ms') for c in controls]),
            'false_interruptions':[sum(r['negative']['triggered'] for r in negative),len(negative)],
            'negative_types':{k:[sum(r['negative']['triggered'] for r in negative if r['negative_type']==k),
                               sum(r['negative_type']==k for r in negative)] for k in sorted({r['negative_type'] for r in group})},
            'caption_states':dict(subs),
        }
    return summary

records=[json.loads(line) for line in ROOT.read_text().splitlines() if line.strip()]
rows=[score(run) for run in records]
summary=summarize(rows)
print(json.dumps(summary,indent=2,ensure_ascii=False))
if len(sys.argv)>3:
    dest=Path(sys.argv[3])
    dest.with_suffix('.json').write_text(json.dumps({'summary':summary,'cases':rows},indent=2,ensure_ascii=False)+'\n')
    with dest.with_suffix('.csv').open('w',newline='') as f:
        cols=['pair','system','case','negative_type','phase','commit_ms','first_packet_ms','first_play_ms','receive_to_play_ms','packets','caption',
              'cut_eligible','cut_success','stop_command_ms','stop_signal_ms','old_peak_after_120ms','negative_eligible','false_stop','errors']
        out=csv.DictWriter(f,fieldnames=cols);out.writeheader()
        for r in rows:
            for phase_name in PHASES:
                p=r[phase_name]
                cut=r['cut'] or {}
                out.writerow(dict(pair=r['pair'],system=r['system'],case=r['case'],negative_type=r['negative_type'],
                  phase=phase_name,commit_ms=p.get('commit_ms'),first_packet_ms=p.get('packet_ms'),first_play_ms=p.get('play_ms'),
                  receive_to_play_ms=p.get('buffer_ms'),packets=p.get('n_packets'),caption=r['captions'][phase_name],
                  cut_eligible=r['cut'] is not None if phase_name=='second' else None,
                  cut_success=cut.get('success') if phase_name=='second' else None,stop_command_ms=cut.get('control_ms') if phase_name=='second' else None,
                  stop_signal_ms=cut.get('quiet_ms') if phase_name=='second' else None,old_peak_after_120ms=cut.get('tail_peak') if phase_name=='second' else None,
                  negative_eligible=r['negative'] is not None if phase_name=='first' else None,
                  false_stop=(r['negative'] or {}).get('triggered') if phase_name=='first' else None,errors=r['errors']))
