import {readFileSync} from 'node:fs'
import {input,inspect,vault} from './isolation.mjs'
import {fail} from './safety.mjs'
import {snapshotView} from './mediation.mjs'

const script=readFileSync(new URL('./baseline.py',import.meta.url),'utf8')
export function stale(){
 fail('STALE_BASE','工作区基线发生变化，无法确认完整的合并链','先核对当前已审计的工作区和来源，不得从旧版本或未确认的分支启动')
}
export function publicationChain(r,tip,records){
 const origin=r.published?r.next?.head:r.head
 if(!tip?.head||!origin)stale()
 const chain=[],heads=new Set()
 let current=tip
 while(current.head!==origin){
   if(heads.has(current.head)||chain.length>=128)stale()
   heads.add(current.head)
   const owners=records.filter(m=>m?.workspace===r.workspace&&m.published&&!m.recycled&&!m.diverged&&
     !m.review&&!m.test&&m.next?.head===current.head&&(!current.source||m.next.source===current.source))
   if(owners.length!==1)stale()
   const owner=owners[0]
   snapshotView(owner)
   chain.unshift(owner)
   current={head:owner.head}
 }
 return chain
}
export async function compareChain(chain){
 const proof=chain.map(({workspace,session,id,project,head,next})=>({workspace,session,id,project,head,next}))
 const paths=JSON.parse(await input(['exec','-i',await inspect(vault),'python3','-I','-B','-c',script],JSON.stringify(proof)))
 if(!Array.isArray(paths)||paths.some(f=>typeof f!=='string'))stale()
 return paths
}
export function touches(changes,files){
 return files.some(file=>changes.some(path=>{
   const a=file.normalize('NFKC').toLowerCase(),b=path.normalize('NFKC').toLowerCase()
   return a===b||a.startsWith(b+'/')||b.startsWith(a+'/')
 }))
}
export function replan(changes=[],tasks=[]){
 const issues=tasks.flatMap((t,index)=>t.files.flatMap((file,i)=>touches(changes,[file])?
   [{path:['tasks',index,'files',i],code:'BASE_CHANGED',message:'需复查 '+file}]:[]))
 throw Object.assign(Error('预检基线已变，未启动新任务'),{code:'BASE_REPLAN',issues:issues.slice(0,48),
   next:'调用 pirten_inspect 核对最新版受影响的文件，调整必要工作后用 pirten_plan 重新预检，再用 usePlan 提交。已合并项不要重投'})
}
