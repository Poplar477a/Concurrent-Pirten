// Offline audit of one logical continuation including subsets which never ran in its first wave.
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {homedir} from 'node:os'
import fs from 'node:fs'
import {randomBytes} from 'node:crypto'
import {docker,vault,inspect,input,location,create,loadPlan,pipe} from './isolation.mjs'
import {removeVerified} from './lifecycle.mjs'
import {digest} from './core.mjs'
const root=join(homedir(),'.dsh/state/pirten')
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
const id=process.argv[2]
assert.match(id,/^[a-f0-9]{64}$/)
const plan=await loadPlan(id)
assert.equal(digest(plan.w,plan.head,plan.scope),id)
assert.ok(plan.scope.parents&&plan.scope.test&&plan.w.tasks.length===32)
const old=plan.scope.previous
const refs=fs.readdirSync(join(root,'native')).flatMap(ws=>fs.readdirSync(join(root,'native',ws)).filter(f=>/^[a-f0-9]{64}\.json$/.test(f)).map(f=>read(join(root,'native',ws,f))))
const ref=refs.find(r=>r.id===id)
assert.equal(ref.previous.at(-1),old)
const supplement=ref.supplement?.id
if(supplement){
 const p=await loadPlan(supplement)
 assert.equal(digest(p.w,p.head,p.scope),supplement)
 assert.equal(p.scope.recoveryOf,id)
}
const rows=[],sources=[],seen=new Set()
for(const {slot,owned_files} of plan.w.tasks){
 const source=plan.scope.parents[slot]
 const folders=[id,...(supplement?[supplement]:[])].filter(b=>fs.existsSync(join(root,b,slot+'.live')))
 assert.equal(folders.length,1)
 const b=folders[0]
 assert.equal(b===supplement,!!ref.supplement?.slots.includes(slot))
 const {metrics:m,result}=read(join(root,b,slot+'.final'))
 const prepared=read(join(root,b,slot+'.prepared'))
 const prev=read(join(root,old,slot+'.final')).metrics
 assert.deepEqual(source,prepared.prior)
 assert.equal(source.batch,old)
 assert.equal(m.base,source.head)
 assert.equal(m.sessions,1)
 assert.equal(m.highEffort&&m.testModelMatched,true)
 assert.equal(m.gitVerified,true)
 assert.equal(m.outside,0)
 assert.equal(source.slot,slot)
 assert.equal(owned_files[0],source.file)
 if(source.kind==='archive')assert.equal(source.head,prev.commit)
 assert.notEqual(prepared.cid,read(join(root,old,slot+'.live')).cid)
 assert.equal(prepared.cid,read(join(root,b,slot+'.live')).cid)
 assert.ok(!seen.has(prepared.cid));seen.add(prepared.cid)
 if(m.archived){
  assert.equal(m.gitAudit,'verified')
  assert.ok((m.released||m.sealed&&m.sealedAt>0)&&m.commit!==source.head&&m.changed===1)
  sources.push({slot,source,b,head:m.commit,count:m.commitCount})
 }
 rows.push({slot,origin:source.kind,recovered:b===supplement,outcome:m.gitAudit,exit:result.exit,calls:m.calls,tools:m.tools,commits:m.commitCount,changed:m.changed,stream:m.streamFailure,provider:m.providerDenied,released:!!m.released,start:m.startMs,end:m.endMs})
}
const code=String.raw`import sys,subprocess as sp,json,re
from pathlib import Path
def git(d,*cmd):
 return sp.check_output(['git','-C',str(d),*cmd],stderr=sp.DEVNULL)
def tree(d,head):
 assert d.resolve()==d and git(d,'rev-parse','HEAD').decode().strip()==head
 return {item.split('\t',1)[1]:item.split('\t',1)[0] for item in git(d,'ls-tree','-r',head).decode().splitlines()}
report=[]
for entry in json.load(sys.stdin):
 s=entry['source']
 before=Path('/audit')/s['batch']/s['source']
 after=Path('/audit')/entry['b']/entry['slot']
 a=tree(before,s['head'])
 b=tree(after,entry['head'])
 file=s['file']
 assert a.pop(file)=='100644 blob '+s['blob']
 assert b.pop(file).startswith('100644 blob ') and a==b
 old=git(before,'show','HEAD:'+file)
 new=git(after,'show','HEAD:'+file)
 assert new!=old
 direct=b'parent '+s['head'].encode('ascii') in git(after,'cat-file','-p','HEAD').split(b'\n\n',1)[0].splitlines()
 if entry['count']==1: assert direct
 report.append(dict(slot=entry['slot'],file=file,direct=direct,oldBytes=len(old),newBytes=len(new),appended=new.startswith(old.rstrip()),head=entry['head'][:10]))
print(json.dumps(report))`
const v=await inspect(vault)
const changes=JSON.parse(await input(['exec','-i',v,'python3','-I','-B','-c',code],JSON.stringify(sources)))
const peak=rows.flatMap(r=>[r.start,r.end]).reduce((n,t)=>Math.max(n,rows.filter(r=>r.start<=t&&t<r.end).length),0)
const stats={sessions:rows.length,distinct:seen.size,archived:changes.length,peak,committedParents:changes.filter(t=>t.direct).length,appendOnly:changes.filter(t=>t.appended).length,calls:rows.reduce((n,r)=>n+r.calls,0),tools:rows.reduce((n,r)=>n+r.tools,0),denied:rows.filter(r=>r.provider).length}
const output={stats,rows,changes}
const save=()=>fs.writeFileSync('continuation-audit.json',JSON.stringify(output,null,2))
save();console.log(stats)
const owner=randomBytes(32).toString('hex')
const cid=await create(location(owner,'recheck').name,owner,'bridge')
try{
 await docker('update','--memory','1g','--memory-swap','1g','--cpus','2',cid)
 const paths=sources.map(s=>s.b+'/'+s.slot+'/'+s.source.file)
 const first=sources[0]
 const original=['isolation.mjs','lifecycle.mjs','guard.mjs','limits.mjs','safety.mjs','session_metrics.py'].map(f=>first.b+'/'+first.slot+'/'+f)
 await pipe(['exec',v,'tar','-C','/audit','-cf','-',...paths,...original],['exec','-i',cid,'tar','--strip-components=2','--no-same-owner','-xf','-','-C','/workspace'])
 await docker('exec',cid,'chmod','755','/workspace')
 const script=String.raw`import pathlib,json,subprocess as sp,re
files=list(pathlib.Path('.').glob('*.test.mjs'))
py=list(pathlib.Path('.').glob('test_*.py'))
def run(cmd):
 r=sp.run(cmd,capture_output=True,timeout=80,text=True)
 result=r.stdout+r.stderr
 return dict(exit=r.returncode,summary=[s for s in result.splitlines() if re.search('^([#ℹ] (pass|fail|todo|skipped|tests) [0-9]+$|OK$|Ran [0-9]+ tests in )',s)][-8:],failures=sorted(set(re.findall(r'([a-z]+\.test\.mjs|test_[a-z]+\.py):\d+',result))) if r.returncode else [])
print(json.dumps(dict(files=len(files)+len(py),node=run(['node','--test','--test-concurrency=4',*map(str,files)]),python=run(['python3','-B','-m','unittest','discover']))))`
 output.recheck=JSON.parse(await docker('exec','--user','65534:65534','-e','TMPDIR=/tmp','-w','/workspace',cid,'python3','-I','-B','-c',script))
 assert.equal(output.recheck.files,sources.length)
 save();console.log(output.recheck)
}finally{
 await docker('stop','-t','2',cid)
 await removeVerified(cid,owner,'recheck')
}
