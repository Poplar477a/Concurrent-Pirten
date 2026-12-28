import {randomBytes} from 'node:crypto'
import {inspect,vault,docker,pipe,create,location} from './isolation.mjs'
import {removeVerified} from './lifecycle.mjs'
import {fail} from './safety.mjs'

export function collectAudited(s,plans,partial=false){
 const expected=new Map()
 const entries=[]
 for(const [batch,plan] of plans){
   if(!/^[0-9a-f]{64}$/.test(batch))fail('INVALID_BATCH','归档批次不合法')
   for(const t of plan.w.tasks){
     if(expected.has(t.slot))fail('INVALID_SLOT','不允许跨批重复任务')
     expected.set(t.slot,{batch,files:t.owned_files})
   }
 }
 const expectedCount=expected.size
 for(const m of s.jobs??[]){
   const t=expected.get(m.slot)
   if(!t)fail('INVALID_SLOT','归档与独占清单不一致')
   expected.delete(m.slot)
   if(m.exit!==0||m.uncommitted||m.outside||m.providerDenied||m.error||m.gitAudit!=='verified'||
      !m.archived||!m.sealed||!/^([a-f0-9]{40})$/.test(m.commit)){
      if(!partial)fail('INCOMPLETE','存在未通过审计的工作，不能发布')
      continue
   }
   entries.push({...t,slot:m.slot,head:m.commit})
 }
 if(!partial&&(expected.size||entries.length!==expectedCount||s.error||s.pause||s.status!=='finished'||s.telemetry==='unavailable'))
   fail('INCOMPLETE','原计划未全部通过，不能发布')
 if(!entries.length)fail('EMPTY_RESULT','尚无通过验收的归档')
 return entries
}

// Only the fixed plugin regression modules and audited test files can enter the runner.
const modules=['guard.mjs','safety.mjs','isolation.mjs','limits.mjs','lifecycle.mjs','session_metrics.py']
const testFile=/^(?:[a-z]+\.test\.mjs|test_[a-z]+\.py)$/
export function checkTree(raw,expected){
 const names=[]
 for(const row of raw.split('\0').filter(Boolean)){
   const parts=row.match(/^100(?:644|755) blob [0-9a-f]{40}\t([a-z._]+)$/)
   if(!parts||(!modules.includes(parts[1])&&!testFile.test(parts[1])))fail('TREE_SCOPE','验收副本包含非预期文件或链接')
   names.push(parts[1])
 }
 if(!modules.every(m=>names.includes(m))||!expected.every(f=>names.includes(f)&&testFile.test(f)))fail('TREE_INCOMPLETE','验收副本缺少模块或测试')
 return names
}
const driver=String.raw`import os,re,json,subprocess as sp
def run(cmd,files):
    if not files:return dict(files=0,exit=0,passed=0,total=0,todo=0,skipped=0)
    p=sp.run(cmd+files,stdin=sp.DEVNULL,capture_output=True,timeout=80)
    text=(p.stdout+p.stderr).decode('utf-8','replace')
    def number(label):
        m=re.search(r'^(?:#|ℹ) '+label+r' (\d+)\s*$',text,re.M)
        return int(m[1]) if m else 0
    python=cmd[0]=='python3'
    ran=re.search(r'Ran (\d+) tests?',text)
    total=int(ran[1]) if python and ran else number('tests')
    skipped=re.search(r'skipped=(\d+)',text)
    skip=int(skipped[1]) if python and skipped else number('skipped')
    return dict(files=len(files),exit=p.returncode,total=total,todo=number('todo'),skipped=skip,
        passed=total-skip if python and p.returncode==0 else number('pass'),
        failures=[f for f in files if f in text] if p.returncode else [])
names=sorted(os.listdir('.'))
print(json.dumps(dict(node=run(['node','--test','--test-concurrency=4'],[f for f in names if f.endswith('.test.mjs')]),
    python=run(['python3','-B','-m','unittest'],[f for f in names if f.startswith('test_') and f.endswith('.py')]))))
`
export async function verifyPythonCandidate(next,root,count){
 const check=ok=>{if(!ok)fail('RECOVERY_TEST_FAILED','候选版本联合测试未通过或无法核验，未推进基线')}
 check(/^[a-zA-Z0-9_][\w-]*$/.test(root)&&/^\/audit\/[a-f0-9]{64}\/mix-[a-f0-9]{24}$/.test(next.source)&&/^[a-f0-9]{40}$/.test(next.head))
 const v=await inspect(vault)
 const git=(...args)=>docker('exec',v,'git','-C',next.source,...args)
 check(await git('rev-parse','HEAD')===next.head&&!(await git('status','--porcelain')))
 const tree=(await git('ls-tree','-rz',next.head,'--',root)).split('\0').filter(Boolean)
 check(tree.length>0&&tree.every(row=>/^100(?:644|755) blob [a-f0-9]{40}\t[\w.-]+(?:\/[\w.-]+)*$/.test(row)))
 const owner=randomBytes(32).toString('hex'),slot='acceptance'
 const cid=await create(location(owner,slot).name,owner,'bridge')
 try{
   await docker('update','--memory','1g','--memory-swap','1g','--cpus','2',cid)
   await pipe(['exec',v,'git','-C',next.source,'archive','--format=tar',next.head,'--',root],
     ['exec','-i',cid,'tar','-C','/workspace','--no-same-owner','-xf','-'])
   await docker('exec',cid,'chmod','755','/workspace')
   const driver="import subprocess as sp,sys,re,json\np=sp.run(['python3','-B','-m','unittest','discover','-s',sys.argv[1]+'/tests'],timeout=85,capture_output=True)\nm=re.search(rb'Ran (\\d+) tests? in [^\\n]+\\s+OK\\s*$',p.stderr)\nprint(json.dumps(int(m[1]) if p.returncode==0 and m else 0))"
   const n=Number(await docker('exec','--user','65534:65534','-e','TMPDIR=/tmp','-w','/workspace',cid,'python3','-I','-B','-c',driver,root))
   check(Number.isSafeInteger(n)&&n>=count)
   return {ok:true,combined:n,revision:next.head,runner:'unittest'}
 }finally{
   await docker('stop','-t','2',cid)
   await removeVerified(cid,owner,slot)
 }
}
export async function runAcceptance(next,entries){
 if(!/^\/audit\/[a-f0-9]{64}\/(?:combined|mix-[a-f0-9]{24})$/.test(next.source)||!/^[a-f0-9]{40}$/.test(next.head))
   fail('INVALID_RECEIPT','无法验证合并快照')
 const v=await inspect(vault)
 const git=(...args)=>docker('exec',v,'git','-C',next.source,...args)
 if(await git('rev-parse','HEAD')!==next.head||await git('status','--porcelain'))fail('TREE_CHANGED','合并快照已变化')
 const names=checkTree(await git('ls-tree','-rz','HEAD'),entries.flatMap(e=>e.files))
 const owner=randomBytes(32).toString('hex'),slot='acceptance'
 const cid=await create(location(owner,slot).name,owner,'bridge')
 try{
   await docker('update','--memory','1g','--memory-swap','1g','--cpus','2',cid)
   await pipe(['exec',v,'git','-C',next.source,'archive','--format=tar',next.head,'--',...names],
     ['exec','-i',cid,'tar','-C','/workspace','--no-same-owner','-xf','-'])
   await docker('exec',cid,'chmod','755','/workspace')
   const result=JSON.parse(await docker('exec','--user','65534:65534','-e','TMPDIR=/tmp','-w','/workspace',cid,'python3','-I','-B','-c',driver))
   const rows=[result.node,result.python]
   if(rows.some(x=>!x||!Number.isInteger(x.exit)||![x.total,x.files,x.passed,x.skipped,x.todo].every(n=>Number.isSafeInteger(n)&&n>=0))||
     rows[0].files+rows[1].files!==names.length-modules.length)fail('INVALID_RESULT','回归汇总与归档清单不匹配')
   for(const row of rows)row.failures=(row.failures||[]).filter(f=>names.includes(f)&&testFile.test(f))
   return {...result,passed:rows.every(x=>x.exit===0&&(!x.files||x.passed>0)),head:next.head.slice(0,12)}
 }finally{
   await docker('stop','-t','2',cid)
   await removeVerified(cid,owner,slot)
 }
}
