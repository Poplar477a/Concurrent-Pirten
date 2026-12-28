// Run offline tests against only the audited trial modules from the sealed merged commit.
import {randomBytes} from 'node:crypto'
import {create,location,docker,pipe,inspect,vault,hasRustImage} from './isolation.mjs'
import {removeVerified} from './lifecycle.mjs'
import assert from 'node:assert/strict'
const root='src/Rust/inference_trial/'
const runner=String.raw`import re,json,tempfile,subprocess as sp,os,time,threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
files=sorted(p for p in Path.cwd().glob('*.rs') if p.name!='lib.rs')
assert len(files)==32
gate=threading.Barrier(len(files))
def suite(src,wait):
    with tempfile.TemporaryDirectory(dir='/tmp') as td:
        dst=Path(td)/'suite'
        def run(args):
            return sp.run(args,cwd=td,env={'TMPDIR':td,'PATH':'/usr/bin:/bin','LC_ALL':'C'},timeout=60,stdout=sp.PIPE,stderr=sp.DEVNULL,stdin=sp.DEVNULL)
        if wait:gate.wait(10)
        start=time.monotonic_ns()
        build=run(['rustc','--test','--edition=2021','-C','codegen-units=1',str(src),'-o',str(dst)])
        end=time.monotonic_ns()
        item=dict(name=src.name,compile=build.returncode,start=start,end=end,passed=0,failed=0,ignored=0)
        if not build.returncode:
            test=run([str(dst),'--test-threads=1','--quiet'])
            m=re.search(rb'test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;',test.stdout)
            item.update(exit=test.returncode)
            if m:item.update(zip(['passed','failed','ignored'],map(int,m.groups())))
        return item
with ThreadPoolExecutor(max_workers=32) as pool:
    results=list(pool.map(lambda src:suite(src,True),files))
peak=max(sum(x['start']<=r['start']<x['end'] for x in results) for r in results)
with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
    src=Path(tmp)/'integration.rs'
    src.write_text(''.join('#[path="'+str(f)+'"] pub mod '+f.stem+';\n' for f in files))
    entry=Path.cwd()/'lib.rs'
    integration=suite(entry if entry.is_file() else src,False)
print(json.dumps(dict(peak=peak,results=results,integration=integration)))`
export async function rustAcceptance(job,expected){
 if(!expected)assert.equal(job.published,true)
 assert.match(job.id,/^[0-9a-f]{64}$/)
 assert.ok(await hasRustImage(job.kit))
 const {source,head}=job.next
 assert.match(source,new RegExp('^/audit/'+job.id+'/(?:combined|mix-[0-9a-f]{24})$'))
 assert.match(head,/^[a-f0-9]{40}$/)
 const v=await inspect(vault)
 const git=(...args)=>docker('exec',v,'git','-C',source,...args)
 assert.equal(await git('rev-parse','HEAD'),head)
 assert.equal(await git('rev-parse','HEAD^'),job.head)
 const files=(await git('diff','--name-only','HEAD^','HEAD')).split('\n')
 if(expected)assert.deepEqual([...files].sort(),[...expected].sort())
 else assert.equal(files.length,32)
 for(const f of files)assert.match(f,/^src\/Rust\/inference_trial\/[a-z0-9_]+\.rs$/)
 const tree=await git('ls-tree','-r',head,'--',root)
 const blobs=tree.split('\n')
 assert.equal(blobs.filter(row=>!row.endsWith('/lib.rs')).length,32)
 for(const row of blobs)assert.match(row,/^100644 blob [0-9a-f]{40}\tsrc\/Rust\/inference_trial\/[a-z0-9_]+\.rs$/)
 const inputs=blobs.map(row=>row.split('\t')[1])
 const owner=randomBytes(32).toString('hex'),slot='rusttest'
 const cid=await create(location(owner,slot).name,owner,'bridge',true)
 try{
   await docker('update','--memory','5g','--memory-swap','5g','--cpus','12',cid)
   await pipe(['exec',v,'git','-C',source,'archive','--format=tar',head,'--',...inputs],['exec','-i',cid,'tar','-C','/workspace','--no-same-owner','-xf','-'])
   await docker('exec',cid,'chmod','755','/workspace')
   const report=JSON.parse(await docker('exec','--user','65534:65534','-w','/workspace/'+root,cid,'python3','-I','-B','-c',runner))
   assert.equal(report.results.length,32)
   const good=x=>x.compile===0&&x.exit===0&&x.passed>0&&x.failed===0
   const failed=report.results.filter(x=>!good(x)).map(x=>x.name)
   const {compile,exit,passed,failed:errors,ignored}=report.integration
   return {head:head.slice(0,12),peak:report.peak,files:report.results.length,failed,
     suites:report.results.map(({name,compile,exit,passed,failed,ignored})=>({name,compile,exit,passed,failed,ignored})),
     passed:report.results.reduce((s,r)=>s+r.passed,0),integration:{compile,exit,passed,errors,ignored},
     ok:!failed.length&&good(report.integration)&&!ignored&&report.results.every(t=>!t.ignored)&&passed===report.results.reduce((n,t)=>n+t.passed,0)}
 }finally{
   await docker('stop','-t','3',cid)
   await removeVerified(cid,owner,slot)
 }
}
