import {sessionList,scheduleCleanup} from './codex-retention.mjs'
import {createInterface} from 'node:readline/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {createCodexControl,version} from './codex-control.mjs'
import {overview,accounts,batch,history,workspaces} from './terminal-view.mjs'
import {readScript,terminalText} from './terminal-input.mjs'

const help=[
 'Pirten · Codex CLI '+version+'　终端面板',
 '  show                 查看账号、并发、保护状态和批次',
 '  accounts             列出账号和序号',
 '  batch <批次序号>      查看槽位、调用、预算及交接状态',
 '  task <批次> <槽号>    阅读任务书',
 '  handoff <批次> <槽号> 阅读交接正文，不生成回收回执',
 '  sessions             查看本机最近 128 条会话 ID（跨账号）',
 '  history / repos      最近调用 / 仓库',
 '  watch                每两秒更新概览，Ctrl+C 退出',
 '  switch <账号序号>     切换账号',
 '  limit <并发>          修改当前账号上限（1、2、4、8、16、32）',
 '  pause / resume       暂停新批次 24 小时 / 解除手动暂停',
 '  import <.sh 路径> <备注> <并发>    只读取文件，导入后另行切换',
 '  menu / help / quit   交互模式 / 帮助 / 退出',
 '序号从 1 开始。交互模式可单独输入 import 或 switch。非交互写入需在末尾加 --confirm。',
 '面板仅展示通过 --account 派发的 Docker 批次。仓库操作请直接用 --repo。'
].join('\n')
const messages=new Map([
 ['format','请核对 .sh 文件路径、大小及编码。'],['invalid profile','脚本字段不完整或不一致。'],
 ['unsupported endpoint','不支持此脚本中的接口地址。'],['duplicate name','备注已存在，请换一个备注。'],
 ['profile limit','账号数量已达上限。'],['keyring unavailable','密钥环不可用，请检查 keyutils 和当前用户权限。'],
 ['dpapi unavailable','Windows 加密保存失败，请检查 Python 和安装目录。'],
 ['session index','会话索引读取失败，请检查本机索引和 Python 环境。'],
 ['unselected','请先导入并切换账号。'],['absent','未找到该条记录，或正文未通过核对。'],
 ['confirm','操作尚未确认。请核对目标和实际额度后在末尾加 --confirm。'],
 ['invalid','参数有误，输入 help 查看用法。'],['busy','设置已变化、正在写入或仍有活动批次，请刷新后重试。']
])
const print=value=>console.log(terminalText(String(value)))
function requireInput(value,code='invalid'){
 if(!value)throw Error(code)
 return value
}
function number(value){
 requireInput(/^[1-9]\d{0,2}$/.test(value))
 return Number(value)
}
function entry(items,key){return requireInput(items[number(key)-1],'absent')}
async function command(control,args,rl){
 const [action,...params]=args
 const confirmed=params.at(-1)==='--confirm'
 if(confirmed)params.pop()
 const [a,b,c]=params
 const count=n=>requireInput(params.length===n)
 const {data,post}=control
 if(action==='help'||action==='--help'){count(0);return help}
 if(action==='sessions'){count(0);return sessionList()}
 if(action==='history'){count(0);return history(data('/recent').recent)}
 if(action==='repos'){count(0);return workspaces(data('/workspaces').projects)}
 const snapshot=data('/batches')
 if(action==='show'){count(0);return overview(snapshot)}
 if(action==='accounts'){count(0);return accounts(snapshot)}
 if(action==='batch'||action==='task'||action==='handoff'){
   count(action==='batch'?1:2)
   const info=entry(snapshot.batches,a)
   if(action==='batch')return batch(info,requireInput(data('/batch/'+info.id),'absent'))
   const slot=entry(info.slots,b)
   const doc=requireInput(data((action==='task'?'/instruction/':'/handoff/')+info.id+'/'+slot),'absent')
   return doc.kind+'\n'+doc.text
 }
 const {account,rev,operatorUntil,levels}=snapshot
 const active=snapshot.accounts.find(item=>item.id===account)
 async function confirm(label){
   if(rl&&!confirmed){
     const answer=await rl.question(terminalText(label)+'　输入 yes 确认 > ')
     return answer.trim().toLowerCase()==='yes'
   }
   return requireInput(confirmed,'confirm')
 }
 const save=(path,fields)=>requireInput(post(path,{account,rev,...fields}),'busy')
 if(action==='import'){
   count(3)
   const limit=number(c)
   requireInput(levels.includes(limit)&&/^[\p{Script=Han}A-Za-z0-9 ]{1,24}$/u.test(b)&&b.trim())
   if(!await confirm('导入「'+b+'」并确认实际额度 '+limit+' 路？'))return '已取消。'
   const result=save('/account-import',{script:readScript(a),name:b,limit})
   return (result.temporary?'已存入当前用户密钥环，最长 6 小时。':'已用 Windows DPAPI 加密保存。')+'请用 accounts 核对后再切换。'
 }
 if(action==='switch'){
   count(1)
   const target=entry(snapshot.accounts,a)
   if(!await confirm('切换到「'+target.name+'」？'))return '已取消。'
   save('/account-switch',{id:target.id})
   return '已切换至「'+target.name+'」，未启动任务。'
 }
 requireInput(['pause','resume','limit'].includes(action))
 requireInput(account!=='original','unselected')
 count(action==='limit'?1:0)
 if(action==='limit'){
   const limit=number(a)
   requireInput(levels.includes(limit))
   if(!await confirm('确认「'+active.name+'」实际额度允许 '+limit+' 路并设置上限？'))return '已取消。'
   save('/limit',{limit,confirmQuota:limit})
   return '账号上限已设为 '+limit+'，仅影响后续批次。'
 }
 const paused=action==='pause'
 if(!await confirm('「'+active.name+'」'+(paused?'暂停新批次 24 小时？':'解除手动暂停？')))return '已取消。'
 save('/operator-pause',{until:operatorUntil,paused})
 return paused?'已暂停新批次，当前批次继续。':'手动暂停已解除，限流和断流保护保持不变。'
}
function explain(error){
 console.error(messages.get(error.message)??'操作失败。请核对参数、账号配置和本机权限。')
}
async function menu(control){
 const rl=createInterface({input:process.stdin,output:process.stdout})
 let closed=false
 rl.once('close',()=>{closed=true})
 try{
   print(help)
   print(overview(control.data('/batches')))
   while(!closed){
     const line=(await rl.question('\npirten > ')).trim()
     if(['q','quit','exit'].includes(line))break
     const args=(line||'show').split(/\s+/)
     try{
       if(line==='import')args.push(await rl.question('.sh 文件路径 > '),await rl.question('账号备注 > '),await rl.question('已确认的并发额度 > '))
       if(line==='switch'){
         print(accounts(control.data('/batches')))
         args.push(await rl.question('账号序号 > '))
       }
       if(line==='watch'){print('请使用独立命令 panel watch，按 Ctrl+C 结束。');continue}
       print(await command(control,args,rl))
     }catch(error){if(!closed)explain(error)}
   }
 }finally{rl.close()}
}
async function main(args){
 const tty=process.stdin.isTTY&&process.stdout.isTTY
 if(!args.length)args=[tty?'menu':'show']
 if(['--help','help'].includes(args[0])&&args.length===1)return print(help)
 const control=createCodexControl()
 if(['menu','watch'].includes(args[0]))scheduleCleanup()
 if(args[0]==='menu'&&args.length===1){requireInput(tty);return menu(control)}
 if(args[0]==='watch'&&args.length===1){
   do{
     if(process.stdout.isTTY)console.clear()
     print(overview(control.data('/batches')))
     await delay(2000)
   }while(true)
 }
 print(await command(control,args,tty?createPrompt():null))
}
function createPrompt(){
 return {async question(label){
   const rl=createInterface({input:process.stdin,output:process.stdout})
   try{return await rl.question(label)}finally{rl.close()}
 }}
}
main(process.argv.slice(2)).catch(error=>{explain(error);process.exitCode=1})
