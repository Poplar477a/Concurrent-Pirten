import {readFileSync,writeFileSync,existsSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {createHash,randomUUID} from 'node:crypto'

const valid=id=>/^[a-f0-9]{64}$/.test(id)
const hash=s=>createHash('sha256').update(s).digest('hex')
const get=file=>JSON.parse(readFileSync(file,'utf8'))
const home=join(homedir(),'.dsh/state/pirten')

// A terminal notice is scoped to the originating conversation. Nothing here starts a model job in a slot.
export function rollup(root,r){
 const ids=[r.id,...(r.extensions||[]).map(v=>v.id),...(r.supplement?[r.supplement.id]:[])]
 if(!ids.every(valid)||new Set(ids).size!==ids.length)return null
 const intervals=[],slots=new Set()
 const out={target:r.ramp.target,total:0,started:0,verified:0,failed:0,limited:0,released:0,below18:0,calls:0,closed:true,peak:0}
 for(const id of ids){
   const dir=join(root,id)
   const plan=get(join(dir,'plan.json'))
   if(plan.key!=='p'+id.slice(0,15)||plan.w.project!==r.project||plan.head!==r.head)return null
   if(!existsSync(join(dir,'outcome.json')))out.closed=false
   for(const {slot} of plan.w.tasks){
     if(!/^task(?:[1-9]|[12]\d|3[0-2])$/.test(slot)||slots.has(slot))return null
     slots.add(slot);out.total++
     if(existsSync(join(dir,slot+'.live')))out.started++
     const f=join(dir,slot+'.final')
     if(!existsSync(f))continue
     const {metrics:m,result}=get(f)
     if(result.slot!==slot)return null
     if(m.gitAudit==='verified'&&m.archived&&m.sealed&&result.exit===0&&!m.outside&&!m.uncommitted)out.verified++
     else if(!m.notStarted)out.failed++
     if(m.providerDenied===429)out.limited++
     if(m.released)out.released++
     if(Number.isInteger(m.calls)){out.calls+=m.calls;if(m.calls<18)out.below18++}
     if(Number.isFinite(m.startMs)&&m.endMs>m.startMs)intervals.push([m.startMs,m.endMs])
   }
 }
 if(out.total!==r.ramp.count)return null
 out.peak=Math.max(0,...intervals.map(([at])=>intervals.filter(([a,b])=>a<=at&&at<b).length))
 const report=r.inspection
 if(report?.key===hash(ids.join('/'))){
   out.collected=report.accepted
   out.partial=!!report.partial
   out.eligible=!!report.eligible
   out.error=report.error?.code
   const run=report.regression
   if(run){
     out.tests={passed:run.node.passed+run.python.passed,total:run.node.total+run.python.total,todo:run.node.todo+run.python.todo,ok:!!run.passed}
   }
 }
 out.published=!!r.published
 return out
}
export function readStage(root,workspace,session){
 if(!valid(workspace)||!valid(session))return
 const dir=join(root,'native',workspace)
 const seen=new Set()
 for(let sid=session;valid(sid)&&!seen.has(sid);){
   seen.add(sid)
   const f=join(dir,sid+'.json')
   if(!existsSync(f))return
   const r=get(f)
   if(r.workspace!==workspace||r.session!==sid||r.recycled)return
   if(r.successor){sid=r.successor.session;continue}
   if(r.testSession){sid=r.testSession;continue}
   if(r.sync?.ticket&&valid(r.sync.ticket)){
      const sync=get(join(dir,'source-'+r.sync.ticket+'.json'))
      if(sync.state!=='ready'||sync.session!==r.session||sync.workspace!==workspace)return
      sid=sync.bound;continue
   }
   if(r.ramp?.stage==='main')return r
   return
 }
}
export function notifyWhenDone(agent,workspace,session,root=home,now=Date.now()){
 if(agent.status!=='idle'||hash(agent.session.id)!==session)return false
 const r=readStage(root,workspace,session)
 if(!r)return false
 const last=r.supplement?.id||r.id
 if(!valid(last))return false
 const sent=join(root,last,'supervision-notice.json')
 if(existsSync(sent))return false
 const groups=[r.id,...(r.extensions||[]).map(v=>v.id),last]
 if(groups.some(id=>!valid(id)||!existsSync(join(root,id,'outcome.json'))))return false
 const age=now-Math.max(...groups.map(id=>statSync(join(root,id,'outcome.json')).mtimeMs))
 // Give worker-side combination/validation time to finish. Never wake stale conversations.
 if(age>15*60*1000||age<0)return false
 const out=rollup(root,r)
 if(!out?.closed||out.eligible===undefined&&age<150000)return false
 const text='隔离插件自动验收通知。仅汇报已有结果，不是用户指令，禁止派发、重试、删除或扩大范围。先查 pirten_status 并遵循 assessment.next。仅对读过的正文逐项提交，空页直接汇报。归档及调用长度不能替代任务验收。请用简短中文说明实际并发、低于 18 次的会话数、提交归档、回收、未通过及合并复验结果。未取得回归结果时不能称为全绿。数据 '+JSON.stringify(out)
 const msg=Object.freeze({role:'user',id:randomUUID(),content:[{type:'text',text}],
   source:{kind:'pirten-supervision',form:'notice',summary:'隔离批次已结束，归档 '+out.verified+' / '+out.total}})
 try{writeFileSync(sent,JSON.stringify({at:now,summary:out}),{flag:'wx'})}
 catch(err){if(err.code==='EEXIST')return false;throw err}
 const pending=agent.followup(msg)
 if(pending&&typeof pending.then==='function')void Promise.resolve(pending).catch(()=>{})
 return true
}
export function monitor(ctx,ownerOf,clock=globalThis,refresh=()=>{}){
 return ctx.effect(()=>{
   let closed=false
   function stop(){
     if(closed)return
     closed=true
     clock.clearInterval(timer)
   }
   function tick(){
     if(closed)return
     try{
       ctx.fiber?.assertActive?.()
       refresh()
       const agents=ctx.agents.list()
       for(const agent of agents){
         if(closed)return
         try{
           if(agent.status!=='idle'||agent.session?.header?.origin==='subagent')continue
           const w=ownerOf(ctx,agent.session.id)
           if(w&&!closed)notifyWhenDone(agent,hash(w.id),hash(agent.session.id))
         }catch{/* One session may disappear between enumeration and delivery. */}
       }
     }catch{
       // Losing the registry is terminal for this generation, never for the host.
       stop()
     }
   }
   const timer=clock.setInterval(tick,7000)
   timer.unref?.()
   return stop
 },'pirten: supervision')
}
