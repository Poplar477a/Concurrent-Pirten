import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {draftOf} from './inherit.mjs'
import {input,inspect,vault,docker} from './isolation.mjs'
import {protectedPath} from './guard.mjs'
import {fail} from './safety.mjs'

const check=ok=>{if(!ok)fail('DRAFT_MISMATCH','草稿与独占清单或基线不一致，已保留原件','核对原始工作树、交接和 Git 差异。不得删除、合并未验收草稿或重投。')}
const hash=s=>createHash('sha256').update(s).digest('hex')
export async function snapshotDraft(ref,owned,base,unsafe,fetch=draftOf){
 check(/^[a-f0-9]{64}$/.test(ref.batch)&&/^task[1-9]\d?$/.test(ref.slot)&&ref.count>0&&ref.count<=owned.length)
 const files=[],dir=join(homedir(),'.dsh/state/pirten',ref.batch)
 let changed=0
 for(const name of owned){
   check(/^[\w.-]+(?:\/[\w.-]+)*$/.test(name)&&!protectedPath(name)&&!name.split('/').some(s=>s==='.'||s==='..'))
   const data=await fetch(ref.batch,ref.slot,name,dir)
   check(!unsafe.test(data)&&!data.includes('\0'))
   const original=await base(name)
   check(/^[a-f0-9]{40}$/.test(original))
   const blob=createHash('sha1').update('blob '+Buffer.byteLength(data)+'\0').update(data).digest('hex')
   if(blob!==original)changed++
   files.push({name,original,sha:hash(data),data})
 }
 check(changed===ref.count)
 const proof=hash(JSON.stringify(files.map(({name,original,sha})=>[name,original,sha])))
 if(ref.proof)check(ref.proof===proof)
 return {proof,files}
}
export async function draftProof(r,t,metric,unsafe){
 const v=await inspect(vault)
 const ref={batch:r.id,slot:t.slot,count:metric.dirtyCount}
 const {proof}=await snapshotDraft(ref,t.owned_files,async name=>{
   const row=await docker('exec',v,'git','--no-replace-objects','-C','/workspace/'+r.project,'ls-tree',r.head,'--',name)
   check(/^100644 blob [a-f0-9]{40}\t/.test(row)&&row.split('\t')[1]===name)
   return row.slice(12,52)
 },unsafe)
 return {...ref,proof}
}
const restore=String.raw`import sys,json,os,hashlib,subprocess as sp
from pathlib import Path
wt=Path.cwd()
records=json.load(sys.stdin)
for entry in records:
    p=wt/entry['name']
    assert p.resolve()==p and p.is_relative_to(wt) and p.is_file() and p.stat().st_nlink==1
    oid=sp.check_output(['git','hash-object','--no-filters','--',entry['name']],text=True).strip()
    assert oid==entry['original'] and hashlib.sha256(entry['data'].encode()).hexdigest()==entry['sha']
for entry in records:
    (wt/entry['name']).write_bytes(entry['data'].encode())
print('restored')`
export async function restoreDraft(ref,owned,cid,dir,unsafe){
 check(/^[a-f0-9]{64}$/.test(ref.proof))
 const {files}=await snapshotDraft(ref,owned,name=>docker('exec',cid,'git','-C',dir,'rev-parse','HEAD:'+name),unsafe)
 check((await input(['exec','-i','-w',dir,cid,'python3','-I','-B','-c',restore],JSON.stringify(files))).trim()==='restored')
}
