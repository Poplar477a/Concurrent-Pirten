import {docker,inspect,vault,create,snapshot} from './isolation.mjs'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
const code=readFileSync(new URL('./source-sync.py',import.meta.url),'utf8')
const sha=x=>/^[a-f0-9]{40}$/.test(x)
export async function syncMAA(checkOnly=false){
 const v=await inspect(vault)
 const owner='source-'+randomUUID()
 const cid=await create('pirten-'+owner,owner,'bridge')
 try{
   const run=(...args)=>docker('exec','-w','/tmp',cid,'python3','-I','-B','-c',code,...args)
   const upstream=await run()
   if(!sha(upstream))throw Error()
   const project='maa-npu-'+upstream.slice(0,12)
   const dest='/workspace/'+project
   const exists=await docker('exec',v,'sh','-ec','if test -e "$1"; then echo yes; fi','sh',dest)
   if(!exists&&!checkOnly){
     const head=await run(upstream)
     if(!sha(head))throw Error()
     await docker('exec',cid,'mv','/tmp/source','/workspace/'+project)
     const stage='/tmp/'+owner
     await snapshot(cid,v,project,'main',head,stage)
     if(await docker('exec',v,'git','-C',stage,'show','HEAD:UPSTREAM_SHA')!==upstream)throw Error()
     await docker('exec',v,'mv','-T','-n',stage,dest)
   }
   const ready=!!exists||!checkOnly
   if(ready&&await docker('exec',v,'git','-C',dest,'show','HEAD:UPSTREAM_SHA')!==upstream)throw Error()
   return {project,upstream,branch:'dev-v2',ready}
 }finally{await docker('rm','-f',cid)}
}
