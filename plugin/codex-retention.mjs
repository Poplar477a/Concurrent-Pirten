// Only the private CLI can request the ID list. No route exposes it over HTTP.
import {expireCredentials} from './codex-accounts.mjs'
import {execFile,execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'

const python=process.platform==='win32'?'python':'python3'
const args=['-B',join(import.meta.dirname,'../codex/plugins/pirten/scripts/pirten.py')]
export function sessionList(){
 try{
   const result=execFileSync(python,[...args,'sessions'],{encoding:'utf8',timeout:10000,windowsHide:true,
     stdio:['ignore','pipe','ignore']})
   const {sessions,limit}=JSON.parse(result)
   return ['最近会话 ID　'+sessions.length+' / '+limit+'　按本机用户汇总',
     ...sessions.map(r=>[new Date(r.at).toISOString(),r.mode,r.batch,r.slot,r.sessionId].join('  '))].join('\n')
 }catch{throw Error('session index')}
}
export function scheduleCleanup(){
 const dir=join(homedir(),'.pirten-codex','sealed')
 let busy=false
 function sweep(){
   try{expireCredentials()}catch{}
   if(busy||!fs.existsSync(dir))return
   try{if(!fs.readdirSync(dir).some(name=>name.endsWith('.json')))return}catch{return}
   busy=true
   // The Python controller owns the process lock, evidence validation and expiry decision.
   execFile(python,[...args,'prune'],{timeout:120000,windowsHide:true},()=>{busy=false})
 }
 sweep()
 const timer=setInterval(sweep,60000)
 timer.unref()
 return ()=>clearInterval(timer)
}
