import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {setTimeout as pause} from 'node:timers/promises'
import {spawn} from 'node:child_process'
import {randomUUID,createHash} from 'node:crypto'
import {syncMAA,syncPublic} from './source-sync.mjs'
import {docker,inspect,vault} from './isolation.mjs'
import {fault,fail} from './safety.mjs'
const valid=s=>/^[a-f0-9]{64}$/.test(s)
const hash=s=>createHash('sha256').update(s).digest('hex')
const root=join(homedir(),'.dsh/state/pirten/native')
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
function write(file,r){
 const stage=file+'.'+randomUUID()
 fs.writeFileSync(stage,JSON.stringify(r),{flag:'wx'})
 fs.renameSync(stage,file)
}
export function readSync(dir,r){
 if(!r?.sync?.ticket)return r?.sync
 const {ticket}=r.sync
 if(!valid(ticket))fail('INVALID_TICKET','取源登记不一致')
 const row=read(join(dir,'source-'+ticket+'.json'))
 if(row.workspace!==r.workspace||row.session!==r.session||row.ticket!==ticket)fail('SOURCE_OWNER','取源绑定失效')
 if(row.state==='pending'&&Date.now()-row.at>2700000){
   row.state='unknown'
   row.error=fault({code:'SOURCE_TIMEOUT',message:'准备超出预期时间，停止派发并保留现场'},'source')
 }
 return row
}
export function sourceActivity(home=root){
 if(!fs.existsSync(home))return []
 const rows=[]
 for(const ws of fs.readdirSync(home).filter(valid)){
   const dir=join(home,ws)
   for(const name of fs.readdirSync(dir).filter(x=>/^source-[a-f0-9]{64}\.json$/.test(x))){
     try{
       const job=read(join(dir,name))
       if(job.workspace!==ws||!valid(job.session)||'source-'+job.ticket+'.json'!==name||!Number.isFinite(job.at))continue
       const view=showSync(readSync(dir,{workspace:ws,session:job.session,sync:{ticket:job.ticket}}))
       rows.push({at:job.at,status:view.status,stage:view.stage,requestedBuild:view.requestedBuild,
         revision:view.revision,repositories:view.repositories,tools:view.tools,error:view.error?.code})
     }catch{}
   }
 }
 return rows.sort((a,b)=>Number(b.status==='pending')-Number(a.status==='pending')||b.at-a.at).slice(0,32)
}
export function showSync(sync){
 const {state,phase,error,setup,build,upstream}=sync
 return {attempt:sync.attempt||1,previousError:sync.previousError,ok:['pending','ready'].includes(state),status:state,stage:phase,source:upstream?'verified':'unverified',branch:sync.urls?undefined:'dev-v2',repositories:sync.repositories,revision:upstream?.slice(0,12),
  scope:sync.urls?'公开仓库固定版本快照，排除项见 repositories，未展开子模块、链接和 LFS': 'MAA 源码与构建脚本快照，不含子模块内容和完整资源包',requestedBuild:setup,
  tools:build?.versions,compiledProject:false,dispatched:false,error,
  next:state==='pending'?'使用 pirten_status 等待，勿重复同步或派发':state==='ready'?'准备完成，保留旧成果，按用户范围决定后续工作':'停止后续派发，保留现场，不切换至旧快照'}
}
export async function launchSource(dir,file,r,turn,setup,urls){
 const ticket=hash(JSON.stringify([r.workspace,r.session,turn,setup,urls]))
 const record=join(dir,'source-'+ticket+'.json')
 const req={ticket,workspace:r.workspace,session:r.session,turn,setup,urls,requested:true,state:'pending',phase:'queued',at:Date.now()}
 if(fs.existsSync(record))fail('DUPLICATE_SOURCE','此请求已登记，请查询准备状态')
 write(record,req)
 r.sync={ticket,requested:true,turn}
 write(file,r)
 const child=spawn(process.execPath,[import.meta.filename,r.workspace,ticket],{detached:true,stdio:'ignore',windowsHide:true})
 try{await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject)});child.unref()}
 catch(e){write(record,{...req,state:'failed',error:fault(e,'source-start')});throw e}
 return showSync(req)
}
export async function processSource(dir,file,req,services){
 const update=more=>{Object.assign(req,more);write(file,req)}
 try{
   update({phase:'source'})
   let fetched
   try{fetched=await services.sync()}
   catch(error){
     // One new, disposable source container only. No model, auth errors or rate limits are replayed.
     if(error.status||!['GIT_TIMEOUT','SOURCE_PROCESS_TIMEOUT','SOURCE_GIT_ERROR'].includes(error.code)||
        error.code==='SOURCE_GIT_ERROR'&&!/timed out|connection reset|early eof|could not resolve host/i.test(error.detail||''))throw error
     update({phase:'source',attempt:2,previousError:fault(error,'source')})
     await (services.pause||pause)(2500)
     fetched=await services.sync()
   }
   const {project,upstream,head}=fetched
   if(!/^[a-f0-9]{40}$/.test(upstream)||!/^[a-f0-9]{40}$/.test(head)||(req.urls?project!=='src-'+head.slice(0,32)||upstream!==head||fetched.repositories?.length!==req.urls.length:project!=='maa-npu-'+upstream.slice(0,12)))fail('UPSTREAM_INVALID','无法核验源码快照')
   const source='/workspace/'+project
   const sid=hash('sync:'+req.session+':'+head)
   const zone='zone-'+sid.slice(0,28)
   update({phase:'workspace',upstream,repositories:fetched.repositories})
   const proof=await services.bind(req.workspace,sid,zone,source,head)
   if(proof.head!==head)fail('SOURCE_MISMATCH','工作区与已验证快照不匹配')
   update({bound:sid,head})
   let build
   if(req.setup){
     update({phase:'toolchain'})
     build=await services.prepare()
     if(!valid(build.kit)||build.missing?.length)fail('MISSING_TOOLS','构建工具尚未准备好')
   }
   const latest=join(dir,'upstream.json')
   if(!fs.existsSync(latest)||(read(latest).at??0)<req.at)write(latest,{source,head,upstream,urls:req.urls,repositories:fetched.repositories,at:req.at,kit:build?.kit})
   update({state:'ready',phase:'complete',build})
 }catch(e){
   update({state:'failed',error:fault(e,req.phase)})
 }
}
if(process.argv[1]===import.meta.filename){
 const [ws,ticket]=process.argv.slice(2)
 if(!valid(ws)||!valid(ticket))throw Error('invalid job')
 const dir=join(root,ws),path=join(dir,'source-'+ticket+'.json'),req=read(path)
 if(req.workspace!==ws||req.ticket!==ticket||!valid(req.session)||req.phase!=='queued'||req.state!=='pending')throw Error('invalid state')
 const code=fs.readFileSync(new URL('./zone.py',import.meta.url),'utf8')
 await processSource(dir,path,req,{
   sync:()=>req.urls?syncPublic(req.urls):syncMAA(),
   bind:async(...args)=>JSON.parse(await docker('exec',await inspect(vault),'python3','-I','-B','-c',code,'open',...args)),
   prepare:async()=> (await import('./toolchain.mjs')).prepareToolchain()
 })
}
