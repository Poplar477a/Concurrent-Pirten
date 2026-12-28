import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,readFileSync,writeFileSync,renameSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'

const hash=id=>createHash('sha256').update(id).digest('hex')
function persist(file,value){
 const data=JSON.stringify(value)
 try{if(readFileSync(file,'utf8')===data)return}catch(e){if(e.code!=='ENOENT')throw e}
 const tmp=file+'.'+randomUUID()+'.tmp'
 writeFileSync(tmp,data,{flag:'wx'})
 try{renameSync(tmp,file)}catch(e){try{unlinkSync(tmp)}catch{}throw e}
}
// Registration is metadata only. Never infer authority or a source from this index.
export function bindings(ctx,root=join(homedir(),'.dsh/state/pirten/native')){
 function bind(ws){
   if(!ws?.id||typeof ws.id!=='string')throw Error('WORKSPACE_NOT_ATTACHED')
   const workspace=hash(ws.id),folder=join(root,workspace)
   const sessions=[...new Set(ws.sessionIds.map(hash))].sort()
   mkdirSync(folder,{recursive:true})
   persist(join(folder,'binding.json'),{schema:1,workspace,sessions})
   return sessions.length
 }
 function refresh(){
   const stats={total:0,bound:0,sessions:0,failed:0}
   try{
     const workspaces=ctx.workspaceRegistry.list()
     stats.total=workspaces.length
     for(const ws of workspaces){
       try{stats.sessions+=bind(ws);stats.bound++}catch{stats.failed++}
     }
     mkdirSync(root,{recursive:true})
     persist(join(root,'bindings.json'),stats)
   }catch{ return null } // The next live sweep retries transient registry or I/O failures.
   return stats
 }
 return {bind,refresh}
}
export function bindingStats(root){
 try{
   const {total,bound,sessions,failed}=JSON.parse(readFileSync(join(root,'bindings.json'),'utf8'))
   if([total,bound,sessions,failed].every(n=>Number.isSafeInteger(n)&&n>=0)&&bound+failed===total)
     return {total,bound,sessions,failed}
 }catch{}
 return null
}
