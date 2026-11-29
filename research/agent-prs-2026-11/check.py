"""Recompute the headline numbers from the published data. No model calls.

    python3 check.py
"""
import csv, json, os

here = os.path.dirname(os.path.abspath(__file__))
data = lambda name: os.path.join(here, 'data', name)

prs = list(csv.DictReader(open(data('greenlight-prs.csv'), encoding='utf-8')))
agent = [p for p in prs if p['agents']]
human = [p for p in prs if not p['agents']]
flag = lambda rows: sum(int(p['szz_flagged']) for p in rows)

screen = [json.loads(l) for l in open(data('greenlight-screening.jsonl'), encoding='utf-8')]
real = lambda r: bool(r.get('bug')) and r.get('introduced') == 'introduced' and bool(r.get('visible'))
share = {g: sum(real(r) for r in screen if r['group'] == g) / sum(1 for r in screen if r['group'] == g) for g in ('agent', 'human')}

gate = [json.loads(l) for l in open(data('greenlight-gate.jsonl'), encoding='utf-8')]
confirmed = {r['id'] for r in screen if r['group'] == 'agent' and real(r)}
buggy = [r for r in gate if r['id'] in confirmed]
clean = [r for r in gate if not r['buggy']]
green = lambda rows: sum(r['verdict'] == 'safe' for r in rows) / len(rows)

pa = flag(agent) / len(agent) * share['agent']
ph = flag(human) / len(human) * share['human']
gb, gc = green(buggy), green(clean)
green_rate = gb * pa / (gb * pa + gc * (1 - pa))

print(f'Merged PRs: {len(prs)}, agent-marked {len(agent)} ({len(agent) / len(prs):.0%})')
print(f'SZZ-flagged: agent {flag(agent)} ({flag(agent) / len(agent):.1%}), no marker {flag(human)} ({flag(human) / len(human):.1%})')
print(f'Screened real: agent {share["agent"]:.0%} of flagged, no marker {share["human"]:.0%}')
print(f'Real bug rate: agent {pa:.1%}, no marker {ph:.1%}')
print(f'Gate green: {gb:.0%} of {len(buggy)} real bugs, {gc:.0%} of {len(clean)} clean')
print(f'Bug rate among green-lit agent PRs: {green_rate:.1%}')

# Intent benchmark: cases both judges agree on, the MATERIAL ones, and what the gate caught.
lab = lambda name: {r['id']: r for r in map(json.loads, open(data(name), encoding='utf-8'))}
opus, sonnet, grapim = lab('intent-judge-opus.jsonl'), lab('intent-judge-sonnet.jsonl'), lab('intent-grapim.jsonl')
agree = [i for i in opus if (opus[i]['verdict'] == 'MATERIAL') == (sonnet[i]['verdict'] == 'MATERIAL')]
material = [i for i in agree if opus[i]['verdict'] == 'MATERIAL']
rest = [i for i in agree if i not in material]
print(f'Intent: judges agree on {len(agree)}/{len(opus)}; MATERIAL {len(material)} ({len(material) / len(agree):.1%})')
print(f'Gate lists the extra work on {sum(bool(grapim[i]["beyond"]) for i in material)}/{len(material)}; green on {sum(grapim[i]["verdict"] == "safe" for i in rest)}/{len(rest)} of the others')
