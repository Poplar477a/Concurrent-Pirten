import {randomBytes} from 'node:crypto'
import assert from 'node:assert/strict'
import {archiveSlot,forkSlot,initProject,vault,prepare,location,docker,inspect,loadPlan,savePlan} from './isolation.mjs'
import {probe,compile,wave,requireSDK} from './core.mjs'
import pilot from './pilot.json' with {type:'json'}
import {join} from 'node:path'
const {Client}=requireSDK('@modelcontextprotocol/sdk/client/index.js')
const {StdioClientTransport}=requireSDK('@modelcontextprotocol/sdk/client/stdio.js')
async function session(name,args){
 const c=new Client({name:'workspace-test',version:'1'})
 await c.connect(new StdioClientTransport({command:process.execPath,args:[join(import.meta.dirname,'server.mjs')]}))
 try{
   const r=await c.callTool({name,arguments:args})
   assert.ok(!r.isError,r.isError?r.content[0].text:'')
   return JSON.parse(r.content[0].text)
 }finally{await c.close()}
}
const plan=await session('plan',{wave:pilot,user_request:'请使用 Pirten 为 pirten-telemetry 开发测试模块'})
const second=await session('workspace',{project:pilot.project})
assert.equal(second.head,plan.head)
assert.equal((await loadPlan(plan.id)).head,plan.head)
await assert.rejects(()=>loadPlan('../bad'))
console.log('cross-session plan and baseline ok')
const id=randomBytes(32).toString('hex'),task=compile(pilot)[0]
const locs=[]
try{
 const checks=await Promise.allSettled(['alpha','beta'].map(async slot=>{
   const loc=await prepare(id,pilot.project,'main',plan.head,{...task,slot,handoff:slot},'none')
   locs.push(loc)
   const sibling=location(id,slot==='alpha'?'beta':'alpha')
   assert.equal(await inspect(loc.cid,id,'none'),loc.cid)
   const r=await docker('exec','-w',loc.dir,loc.cid,'sh','-ec',
     'test ! -e "$1"; test ! -e "$2"; test ! -e "$3"; test -f "$4/config.toml"; test -f "$5/prompt"; test ! -e /var/run/docker.sock; test ! -e /test-dataset; git branch --show-current; cat "HANDOFF-$6.md"',
     'sh',sibling.dir,sibling.home,sibling.tmp,loc.home,loc.tmp,slot)
   assert.equal(r,loc.branch+'\n'+slot)
   const p=await probe(pilot.project,loc.key,plan.head,[slot],loc.cid)
   assert.equal(p.slots[slot].commit,plan.head)
   assert.equal(p.slots[slot].uncommitted,false)
   assert.equal(p.slots[slot].gitVerified,true)
   await docker('exec','-w',loc.dir,loc.cid,'sh','-ec','echo audit > proof.txt; git add proof.txt; git commit -qm audit')
   const post=(await probe(pilot.project,loc.key,plan.head,[slot],loc.cid)).slots[slot]
   assert.equal(post.gitVerified,true)
   assert.equal(post.commitCount,1)
   assert.deepEqual(post.touched,['proof.txt'])
   const run=()=>docker('exec','-w',loc.dir,'-e','CODEX_HOME='+loc.home,'-e','TMPDIR='+loc.tmp,'-e','PIRTEN_SLOT='+slot,'-e','PATH=/tmp:/usr/bin:/bin',loc.cid,'sh','-e',loc.tmp+'/slot.sh')
   await docker('exec',loc.cid,'ln','-s','/bin/true','/tmp/codex')
   await run()
   await assert.rejects(run)
   if(slot==='alpha'){
     const testProject='check-'+id.slice(0,12),v=await inspect(vault)
     await archiveSlot(loc.cid,id,slot,pilot.project,post.commit)
     await forkSlot(testProject,id,slot,post.commit)
     assert.equal((await probe(testProject)).head,post.commit)
     await assert.rejects(()=>initProject(testProject))
     await docker('exec',v,'mv','/workspace/'+testProject,'/tmp/'+testProject)
     await initProject(testProject)
     assert.equal((await probe(testProject)).clean,true)
     await docker('exec',v,'mv','/workspace/'+testProject,'/tmp/'+testProject+'-blank')
     console.log('Git archive, explicit fork, no overwrite and blank bootstrap ok')
   }
   console.log(slot,'branch, handoff, git, mount and sibling checks ok')
 }))
 for(const r of checks)if(r.status==='rejected')throw r.reason
 assert.notEqual(locs[0].cid,locs[1].cid)
 await assert.rejects(()=>prepare(id,pilot.project,'main',plan.head,{...task,slot:'alpha'},'none'))
 console.log('duplicate refused')
}finally{
 for(const loc of locs){
   await inspect(loc.cid,id,'none')
   await docker('rm','-f',loc.cid)
 }
}
