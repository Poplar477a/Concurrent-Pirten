import {digest,compile,start,bindAccount,registered} from './core.mjs'
import {loadPlan,savePlan,hasRustImage} from './isolation.mjs'
import {cooldown} from './lifecycle.mjs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import fs from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
const root=join(homedir(),'.dsh/state/pirten')
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
export function eligible(result,metrics,live){
 return !live&&!metrics.calls&&!metrics.sessions&&!metrics.archived&&!metrics.commit&&(
   (metrics.phase==='frozen'&&metrics.notStarted&&result.exit===null)||
   (metrics.phase==='prepare_failed'&&result.exit===125&&metrics.error?.stage==='prepare'&&metrics.error.code==='ERR_STREAM_PREMATURE_CLOSE'))
}
export function untouchedRust(result,metrics,live){
 return !live&&result.slot&&metrics.calls==null&&metrics.sessions==null&&!metrics.providerDenied&&!metrics.archived&&!metrics.commit&&
  ((metrics.phase==='frozen'&&metrics.notStarted===true&&result.exit===null)||
   (metrics.phase==='prepare_failed'&&result.exit===125&&metrics.error?.stage==='prepare'&&metrics.error.code==='TOOLCHAIN_INSTALL_TIMEOUT'))
}
export async function finishPending(r,dir,file,save,rust=false){
 assert.ok((rust?!r.test&&!r.review&&r.maa&&r.kit:r.test&&r.previous?.length)&&registered(r.id)&&!r.recycled&&!r.supplement&&!r.successor)
 const old=join(root,r.id)
 const done=read(join(old,'outcome.json'))
 assert.ok(done.status==='needs_review'&&done.pause?.reason==='preparation_failed')
 const original=await loadPlan(r.id)
 const {w,scope,head}=original
 assert.ok(scope.native&&w.project===r.project&&r.head===head&&w.tasks.length===32)
 if(rust){
   assert.ok(!scope.test&&scope.mode==='implement'&&!scope.recoveryOf&&scope.kit===r.kit&&await hasRustImage(r.kit))
   assert.ok(w.tasks.every(t=>t.owned_files.length===1&&/^src\/Rust\/inference_trial\/[a-z0-9_]+\.rs$/.test(t.owned_files[0])))
 }else assert.ok(scope.test&&scope.previous===r.previous.at(-1))
 assert.equal(digest(w,head,scope),r.id)
 const tasks=[]
 for(const t of w.tasks){
   const {slot}=t
   const {metrics,result}=read(join(old,slot+'.final'))
   const live=fs.existsSync(join(old,slot+'.live'))
   assert.equal(result.slot,slot)
   if(live){
     if(rust)assert.ok(result.exit===0&&metrics.archived&&metrics.gitAudit==='verified'&&metrics.sealed&&!metrics.outside&&!metrics.providerDenied)
     continue
   }
   if(rust)assert.ok(untouchedRust(result,metrics,live)&&!fs.existsSync(join(old,slot+'.prepared')))
   else assert.ok(eligible(result,metrics,live)&&scope.parents[slot].slot===slot)
   tasks.push(t)
 }
 assert.equal(tasks.length+done.started.executing,32)
 assert.ok(tasks.length&&scope.channel==='pirten'&&!cooldown(root,scope.account))
 const fingerprint=createHash('sha256').update('unstarted:'+r.id).digest('hex')
 const next=bindAccount({...scope,fingerprint,recoveryOf:r.id,maxTasks:tasks.length})
 assert.ok(next.account===scope.account&&next.provider===scope.provider)
 const wave={...w,tasks,parallel:tasks.length}
 compile(wave)
 const id=digest(wave,head,next)
 assert.ok(!registered(id))
 await savePlan(id,{w:wave,head,scope:next,until:Date.now()+900000})
 r.supplement={id,slots:tasks.map(t=>t.slot)}
 save(file,r)
 await start(wave,head,id,next)
 return {status:'queued',jobs:tasks.length,unchanged:32-tasks.length}
}
