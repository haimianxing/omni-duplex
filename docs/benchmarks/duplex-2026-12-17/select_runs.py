"""Select complete paired runs with a drained image/text seed, independent of outcome."""
from pathlib import Path
import json
import sys

first=Path(sys.argv[1])
reruns=Path(sys.argv[2]) if len(sys.argv)>2 else None

def read_rows(file):
    if file is None or not file.exists():
        return {}
    rows={}
    for line in file.read_text().splitlines():
        if line.strip():
            run=json.loads(line)
            key=(run['pair'],run['system'])
            if key in rows:
                raise ValueError(f'duplicate run {key}')
            rows[key]=run
    return rows

def eligibility(run):
    if not run:
        return None, 'missing'
    first_input=run.get('inputs',{}).get('first')
    seed_signal=run.get('seedSound')
    if not first_input or not seed_signal:
        return None,'seed-or-voice-unavailable'
    seed_t=run.get('seedT')
    seed_packet=next((e for e in run.get('events',[]) if e.get('bytes') and e['t']>=seed_t),None)
    if not seed_packet or not seed_packet.get('response'):
        return None,'missing-seed-packet'
    size=sum(e.get('bytes',0) for e in run['events'] if e['response']==seed_packet['response'])
    # 覆盖采样抖动和首个有声样本前的短静音，超过此容差才判定预置轮未播完。
    separation=first_input['start']-(seed_signal+size/48)
    return round(separation,1),None if separation>=-150 else 'seed-overlap'

initial=read_rows(first)
again=read_rows(reruns)
chosen=[]; status=[]
for pair in range(1,9):
    keys=[(pair,name) for name in ('omni','official')]
    check=[eligibility(initial.get(k)) for k in keys]
    if all(why is None for _,why in check):
        chosen.extend(initial[k] for k in keys)
        status.append((pair,'initial',check))
        continue
    rerun_check=[eligibility(again.get(k)) for k in keys]
    if all(why is None for _,why in rerun_check):
        chosen.extend(again[k] for k in keys)
        status.append((pair,'rerun',check,rerun_check))
    else:
        status.append((pair,'requires-rerun',check,rerun_check))
if len(sys.argv)>3:
    Path(sys.argv[3]).write_text(''.join(json.dumps(row,ensure_ascii=False)+'\n' for row in chosen))
print(json.dumps(status,ensure_ascii=False))
