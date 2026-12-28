// Fresh container, no account configuration or model access. Execute only audited test files.
import {inspect,docker,vault,create,location,input} from './isolation.mjs'
import {removeVerified} from './lifecycle.mjs'
import {randomBytes} from 'node:crypto'
import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import assert from 'node:assert/strict'
import {originalStressBatch} from './panel-load.mjs'
const listing=await (await fetch('http://127.0.0.1:18732/batches',{headers:{'X-Pirten-View':'1'}})).json()
const {batch:{id,slots,state},plan}=await originalStressBatch(listing.batches)
assert.notEqual(state,'pending')
const dir=join(homedir(),'.dsh/state/pirten',id)
const manifest=[]
for(const slot of slots){
 const {metrics:m,result}=JSON.parse(fs.readFileSync(join(dir,slot+'.final')))
 if(!m.archived||m.gitAudit!=='verified')continue
 assert.ok(!m.outside&&!m.uncommitted&&result.exit===0&&m.changed===1)
 const filename=plan.w.tasks.find(t=>t.slot===slot).owned_files[0]
 assert.match(filename,/^(?:[a-z]+\.test\.mjs|test_[a-z]+\.py)$/)
 manifest.push([slot,m.commit,filename])
}
const v=await inspect(vault)
const read=String.raw`import json,sys,subprocess as sp,re
batch,base,manifest=sys.argv[1:]
out={}
for slot,sha,name in json.loads(manifest):
    assert re.fullmatch('task[0-9]+',slot)
    p='/audit/'+batch+'/'+slot
    def git(*args):return sp.check_output(['git','-C',p,*args],text=True)
    assert git('rev-parse','HEAD').strip()==sha
    assert git('ls-tree','HEAD',name).startswith('100644 blob')
    text=git('show','HEAD:'+name)
    assert len(text)<100000
    out[name]=text
    if len(out)==1:
        for module in ('safety.mjs','guard.mjs','limits.mjs','isolation.mjs','lifecycle.mjs','session_metrics.py'):
            out[module]=git('show','HEAD:'+module)
print(json.dumps(out))`
let payload=await docker('exec',v,'python3','-I','-B','-c',read,id,plan.head,JSON.stringify(manifest))
const patched=process.argv.includes('--patched')
if(patched){
 const docs=JSON.parse(payload)
 docs['safety.mjs']=fs.readFileSync('safety.mjs','utf8')
 const todo=docs['contact.test.mjs'].match(/\{todo: '已知缺陷，见测试注释'\}/g)||[]
 assert.equal(todo.length,2)
 docs['contact.test.mjs']=docs['contact.test.mjs'].replaceAll("{todo: '已知缺陷，见测试注释'}","{}")
 payload=JSON.stringify(docs)
}
const owner=randomBytes(32).toString('hex'),slot='recheck'
const loc=location(owner,slot)
const cid=await create(loc.name,owner,'bridge')
try{
 await docker('update','--memory','1g','--memory-swap','1g','--cpus','2',cid)
 await input(['exec','-i',cid,'python3','-I','-B','-c','import json,sys,pathlib; p=pathlib.Path("/workspace");p.chmod(0o755); [(p/k).write_text(v) for k,v in json.load(sys.stdin).items()]'],payload)
 const script=String.raw`import re,subprocess as sp,json,pathlib
def run(cmd):
    p=sp.run(cmd,capture_output=True,text=True,timeout=90)
    raw=p.stdout+p.stderr
    lines=[ln for ln in raw.splitlines() if re.search(r'^([ℹ#] (tests|pass|fail|skipped|todo|cancelled) \d+$|Ran \d+ tests? in |OK$|FAILED \()',ln)]
    return dict(exit=p.returncode,summary=lines[-9:],failedFiles=list(set(re.findall(r'([a-z]+\.test\.mjs|test_[a-z]+\.py):\d+',raw))) if p.returncode else [])
print(json.dumps(dict(node=run(['node','--test','--test-concurrency=4',*sorted(str(p) for p in pathlib.Path('.').glob('*.test.mjs'))]),python=run(['python3','-B','-m','unittest','discover']))))`
 const r=JSON.parse(await docker('exec','--user','65534:65534','-e','TMPDIR=/tmp','-w','/workspace',cid,'python3','-I','-B','-c',script))
 fs.writeFileSync(patched?'white-egret-patched.json':'white-egret-recheck.json',JSON.stringify({files:manifest.length,...r},null,2))
 console.log({files:manifest.length,...r})
}finally{
 await docker('stop','-t','3',cid)
 await removeVerified(cid,owner,slot)
}
