import {scheduleCleanup} from './codex-retention.mjs'
import {createCodexControl,version} from './codex-control.mjs'
import {servePanel} from './panel-http.mjs'

export function createCodexWeb({state,port,listen,maxConcurrent,maxStreams}={}){
 const {data,post}=createCodexControl({state})
 function health(){
   const {account,provider,limit,batches,occupied,transport,quotaPaused,incomplete,operatorUntil}=data('/batches')
   return {ok:true,name:'pirten-dashboard',version,account,provider,limit,occupied,transport,
     quotaPaused,incomplete,operatorUntil,operatorPaused:operatorUntil>0,
     counts:{batches:batches.length,active:batches.filter(b=>b.active).length}}
 }
 return servePanel({data,post,health,version,codexAccounts:true,port,listen,maxConcurrent,maxStreams,
   onListen:state===undefined?scheduleCleanup:undefined})
}
export function startCodexWeb(){
 const app=createCodexWeb()
 app.once('listening',()=>console.log('Pirten Codex CLI-Web  http://127.0.0.1:18732/　按 Ctrl+C 停止'))
 app.once('error',error=>{
   if(error.code==='EADDRINUSE')console.error('端口 18732 已被占用。请先检查现有面板。')
   process.exitCode=1
 })
}
if(process.argv[1]&&import.meta.filename===process.argv[1])startCodexWeb()
