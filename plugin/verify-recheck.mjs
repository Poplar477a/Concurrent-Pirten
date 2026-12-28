import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {prepare,docker,input} from './isolation.mjs'
import {removeVerified} from './lifecycle.mjs'
import {compile} from './core.mjs'
import {planTasks} from './coordinator.mjs'
import {checks} from './selfcheck.mjs'
// Exercise the real Docker preparation and isolated recheck logic with a local fixture.
// Only the subprocess invocation is replaced. No API credential is mounted or sent.
const [project,head]=process.argv.slice(2)
assert.match(project,/^zone-[a-f0-9]{28}$/)
assert.match(head,/^[a-f0-9]{40}$/)
for(const provider of ['free','ws']){
 const id=randomBytes(32).toString('hex')
 const t=compile(planTasks(project,checks))[0]
 const loc=await prepare(id,project,'main',head,{...t,provider})
 try{
   const fixture=readFileSync('second-pass.py','utf8').split("if __name__")[0]+String.raw`
work,home,tmp=map(Path,sys.argv[1:4])
commit,config,provider=sys.argv[4:]
os.chdir(work)
settings=(home/'config.toml').read_text()
assert 'model = "gpt-6.3-astra"' in settings and 'model_reasoning_effort = "high"' in settings
assert 'commandcode' not in settings.casefold()
assert ('https://api.pirten.com' if provider=='ws' else 'https://free.pirten.com/v1') in settings
assert ('supports_websockets = true' in settings)==(provider=='ws')
assert not (home/'sessions').exists()
assert 'HANDOFF-task1.md' in (home/'AGENTS.md').read_text()
assert 'HANDOFF-task1.md' in (home/'skills/session-handoff/SKILL.md').read_text()
assert '$session-handoff' in (tmp/'prompt').read_text()
assert 'Stop' in json.loads((home/'hooks.json').read_text())['hooks']
sid='00000000-0000-4000-8000-000000000001'
sessions=home/'sessions'
sessions.mkdir()
trace=sessions/('rollout-fixture-'+sid+'.jsonl')
data=json.dumps({'type':'session_meta','payload':{'cwd':str(work),'id':sid}})+'\n'
usage=json.dumps({'type':'token_usage_record','payload':{'usage':{'input_tokens':5000}}})+'\n'
trace.write_text(data+usage*17)
(tmp/'exit.code').write_text('0')
(tmp/'exec.end').write_text('1')
(tmp/'agent.err').touch()
from unittest.mock import patch
real=sp.run
seen=[]
def run(args,**kwargs):
    if args[0]=='git':return real(args,**kwargs)
    assert 'resume' in args and args[-2:]==[sid,'-'] and '--last' not in args and 'high' in args
    assert kwargs['input'] and str(tmp/'review.once'/'final.txt') in args
    seen.append(True)
    with trace.open('a') as f:f.write(usage*3)
    return sp.CompletedProcess(args,0)
with patch.object(sp,'run',side_effect=run):
    for invalid in [0,16,18]:
        try:review(work,home,tmp,commit,config,invalid)
        except ValueError:pass
        else:raise AssertionError('unsafe first pass')
    for path in [home/'AGENTS.md',home/'skills/session-handoff/SKILL.md']:
        before=path.read_bytes()
        path.write_bytes(before+b'changed')
        try:review(work,home,tmp,commit,config,17)
        except ValueError:pass
        else:raise AssertionError('rule change accepted')
        path.write_bytes(before)
    assert review(work,home,tmp,commit,config,17)==0
    assert len(seen)==1 and (tmp/'review.once/first.end').exists()
    trace.write_text(data+usage*17)
    try:review(work,home,tmp,commit,config,17)
    except FileExistsError:pass
    else:raise AssertionError('replay')
assert len(seen)==1
print('OK')
`
   assert.equal(await input(['exec','-i',loc.cid,'python3','-I','-B','-',loc.dir,loc.home,loc.tmp,head,loc.configDigest,provider],fixture),'OK')
   console.log(provider,'prepared, checked, simulated second pass once')
 }finally{
   await docker('stop','-t','2',loc.cid)
   await removeVerified(loc.cid,id,t.slot)
 }
}
