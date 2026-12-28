import {docker,inspect,vault,create,snapshot,pipe} from './isolation.mjs'
import {randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {readFileSync} from 'node:fs'
const code=readFileSync(new URL('./source-sync.py',import.meta.url),'utf8')
const sha=x=>/^[a-f0-9]{40}$/.test(x)
// Copy only Git blobs. No prior branch, head, or user working copy can select the checkout.
export async function warmObjects(v,cid,run=docker,transfer=pipe){
 const code=`from pathlib import Path
import re,subprocess as sp
for p in sorted(Path('/workspace').iterdir(),key=lambda x:x.stat().st_mtime,reverse=True):
    if not re.fullmatch('maa-npu-[a-f0-9]{12}',p.name) or p.resolve()!=p or (p/'.git').is_symlink():continue
    def git(*args):return sp.check_output(['git','--no-optional-locks','-C',str(p),*args],stderr=sp.DEVNULL).decode().strip()
    try:
        if git('rev-parse','--show-toplevel')!=str(p) or git('status','--porcelain'):continue
        sha=git('show','HEAD:UPSTREAM_SHA')
        if not re.fullmatch('[a-f0-9]{40}',sha) or p.name!='maa-npu-'+sha[:12]:continue
        print(p.name,git('rev-parse','HEAD'));break
    except sp.CalledProcessError:continue`
 const [project,head]=(await run('exec',v,'python3','-I','-B','-c',code)).split(' ')
 if(!/^maa-npu-[a-f0-9]{12}$/.test(project)||!sha(head))return false
 await run('exec',cid,'git','init','-q','--bare','/tmp/verified-blobs')
 await transfer(['exec',v,'sh','-ec','cd "$1"; git ls-tree -r --format="%(objectname)" "$2" | sort -u | git pack-objects --stdout','sh','/workspace/'+project,head],
 ['exec','-i',cid,'git','-C','/tmp/verified-blobs','index-pack','--stdin','--strict'])
 return true
}
export async function syncMAA(checkOnly=false){
 const v=await inspect(vault)
 const owner='source-'+randomUUID()
 const cid=await create('pirten-'+owner,owner,'bridge')
 try{
   const run=async(...args)=>{
     const timeout=args.length?1080000:65000
     try{
       return (await promisify(execFile)('docker.exe',['exec','-w','/tmp',cid,'python3','-I','-B','-c',code,...args],{windowsHide:true,timeout,maxBuffer:1e6})).stdout.trim()
     }catch(e){
       const marker=String(e.stderr||'').match(/SOURCE_(?:GIT_FAILURE|TIMEOUT) [\w -]{1,100}/)?.[0]
       const stage=args.length?'checkout':'resolve'
       const problem={2:'REMOTE_ID',4:'BRANCH_MOVED',5:'TREE_SCOPE',6:'MISSING_FILE',7:'WORKTREE_BYTES',8:'SNAPSHOT_BYTES'}[e.code]
       const expired=e.killed||marker?.startsWith('SOURCE_TIMEOUT')
       const reason=problem?'官方源码与隔离快照不一致':expired?'获取官方源码超时':'官方源码获取失败'
       const error=Object.assign(Error(reason+'，已阻止使用旧基线'),{
        code:problem|| (marker?.startsWith('SOURCE_TIMEOUT')?'GIT_TIMEOUT':e.killed?'SOURCE_PROCESS_TIMEOUT':e.signal?'SOURCE_INTERRUPTED':'SOURCE_GIT_ERROR'),
        signal:e.signal,exit:e.code,detail:marker||stage+(expired?' deadlineMs='+timeout:' '+(problem||'did not complete')),retryable:false,
        status:Number(marker?.match(/\b(429|403|502|503)\b/)?.[1])||null,
        next:'保留原有成果，先核对源获取阶段，不改用既有快照或切换宿主执行'
       })
       throw error
     }
   }
   const upstream=await run()
   if(!sha(upstream))throw Error()
   const project='maa-npu-'+upstream.slice(0,12)
   const dest='/workspace/'+project
   const exists=await docker('exec',v,'sh','-ec','if test -e "$1"; then echo yes; fi','sh',dest)
   if(!exists&&!checkOnly){
     const warm=await warmObjects(v,cid)
     const head=await run(upstream,warm?'objects':'empty')
     if(!sha(head))throw Error()
     await docker('exec',cid,'mv','/tmp/source','/workspace/'+project)
     const stage='/tmp/'+owner
     await snapshot(cid,v,project,'main',head,stage)
     if(await docker('exec',v,'git','-C',stage,'show','HEAD:UPSTREAM_SHA')!==upstream)throw Error()
     await docker('exec',v,'mv','-T','-n',stage,dest)
   }
   const ready=!!exists||!checkOnly
   if(ready&&await docker('exec',v,'git','-C',dest,'show','HEAD:UPSTREAM_SHA')!==upstream)throw Error()
   const head=ready?await docker('exec',v,'git','-C',dest,'rev-parse','HEAD'):null
   if(ready&&(!sha(head)||await docker('exec',v,'git','-C',dest,'status','--porcelain')))throw Error('unclean upstream')
   return {project,upstream,branch:'dev-v2',ready,head}
 }finally{await docker('rm','-f',cid)}
}
