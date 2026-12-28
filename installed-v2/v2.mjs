import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {writeFileSync} from 'node:fs'
export const name='dsh-pirten-native'
export const inject=['tools','workspaceRegistry']
const hash=s=>createHash('sha256').update(s).digest('hex')
export function contextOf(ctx,exec){
 const session=exec.agent?.session
 if(!session?.id||session.header?.origin==='subagent')throw Error('ROOT_SESSION_REQUIRED')
 const matches=ctx.workspaceRegistry.list().filter(w=>w.sessionIds.includes(session.id))
 if(matches.length!==1)throw Error('WORKSPACE_NOT_ATTACHED')
 const ws=matches[0]
 const turns=[]
 for(const e of session.snapshotEvents(0)){
  if(e.type==='turn/start')turns.push('')
  if(e.type==='user/message'&&e.data?.source?.kind==='user'&&turns.length){
    const c=e.data.content
    turns[turns.length-1]+=(typeof c==='string'?c:c.filter(x=>x.type==='text').map(x=>x.text).join('\n'))
  }
 }
 return {workspace:hash(ws.id),session:hash(session.id),turn:turns.length,request:turns.at(-1)||''}
}
const dir=join(homedir(),'.dsh/plugins/dsh-pirten-native')
function run(input){
 return new Promise((resolve,reject)=>{
  const child=spawn('C:\\Program Files\\nodejs\\node.exe',[join(dir,'coordinator.mjs')],{windowsHide:true,stdio:['pipe','pipe','ignore'],timeout:220000})
  let out=''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data',s=>out+=s)
  child.on('error',()=>reject(Error('NODE_UNAVAILABLE')))
  child.stdin.on('error',()=>{})
  child.on('close',code=>{try{resolve(JSON.parse(out))}catch{reject(Error('COORDINATOR_EXIT_'+code))}})
  child.stdin.end(JSON.stringify(input))
 })
}
export function apply(ctx,config={}){
 if(!config.scoped){
 const service=spawn('C:\\Program Files\\nodejs\\node.exe',[join(dir,'dashboard.mjs')],{windowsHide:true,stdio:'ignore'})
 service.on('error',()=>{})
 ctx.on('dispose',()=>{if(service.exitCode===null)service.kill()})
  writeFileSync(join(dir,'active.json'),JSON.stringify({version:'2.0.1',pid:process.pid,at:Date.now()}))
  return
 }
 const str={type:'string'}
 const job={type:'object',additionalProperties:false,required:['task','files','acceptance'],properties:{task:str,files:{type:'array',items:str},acceptance:str}}
 const tools={
  workspace:['自动绑定当前工作区和会话，识别已有项目、已审计成果和空白项目，无需填写内部参数。',{}],
  propose:['从零项目第一轮保存需求摘要并向用户确认。不能启动任务。',{summary:str}],
  develop:['按当前用户授权启动独立开发。每项写明具体任务、独占文件、测试验收。默认一项。无需传项目编号和用户原文。',{tasks:{type:'array',items:job}}],
  review:['自动复核已有项目，只写隔离报告和离线测试。',{}],
  status:['追踪本会话最近任务，无需批次号。待处理时可等待最多 30 秒。',{wait:{type:'integer',minimum:0,maximum:30}}],
  result:['核验本会话归档并读取脱敏报告或开发摘要。',{}],
  check:['仅在明确要求测试插件时使用固定的两项隔离回归测试，使用 CommandCode DeepSeek V4.1 Flash 高强度，不调用 Pirten。',{}],
  sync:['仅按用户明确要求同步 MAA 官方 dev-v2 精简源码到独立基线。',{}],
  recycle:['预览本会话可清理范围，用户明确同意后回收已停止容器、隔离副本。保留提交和审计。',{confirm:{type:'boolean'}}]
 }
 for(const [action,[description,properties]] of Object.entries(tools)){
  ctx.tools.register({name:'pirten_'+action,host:'independent',description,timeoutMs:240000,
   parameters:{type:'object',properties,additionalProperties:false},
   output:{schema:{type:'object',additionalProperties:true},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]},
   async execute(args,exec){
    try{return await run({...contextOf(ctx,exec),action,args})}
    catch(e){return {ok:false,error:{action,code:/^[A-Z_0-9]+$/.test(e.message)?e.message:'CONTEXT_UNAVAILABLE',retryable:true,next:'重新读取当前上下文，不要询问内部参数或重复派发'}}}
   }
  })
 }
}
