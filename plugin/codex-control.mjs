import {createWorkspaceExport} from './workspace-export.mjs'
// Local operations shared by the terminal and the loopback Web adapter.
import fs from 'node:fs'
import {basename,dirname,join} from 'node:path'
import {codexDashboard} from './codex-state.mjs'
import {operatorPause,updateOperatorPause} from './operators.mjs'
import {developerLimit,levels,locked,profiles,switchAccount,updateLimit,removeAccount,persistAccount} from './limits.mjs'
import {accountRoot,importTestProfile,eraseCodexCredential,persistCredential} from './codex-accounts.mjs'

const manifest=new URL('../codex/plugins/pirten/.codex-plugin/plugin.json',import.meta.url)
export const version=JSON.parse(fs.readFileSync(manifest,'utf8')).version
export function createCodexControl({state=accountRoot}={}){
 if(!['linux','win32'].includes(process.platform))throw Error('unsupported platform')
 fs.mkdirSync(state,{recursive:true,mode:0o700})
 const path=join(state,'limits.json')
 if(!fs.existsSync(path)){
   locked(state,()=>{
     if(fs.existsSync(path))return
     const initial={account:'original',rev:0,limit:2,confirmed:2,
       accounts:[{id:'original',name:'未选择测试账号',provider:'free',limit:2,confirmed:2}]}
     fs.writeFileSync(path,JSON.stringify(initial),{flag:'wx',mode:0o600})
   })
   if(!fs.existsSync(path))throw Error('busy')
 }
 const query=codexDashboard(basename(state)==='web'?dirname(state):state)
 function data(path){
   const doc=profiles(state),view=query(path,doc.account)
   if(path!=='/batches')return view
   const {limit,confirmed,provider}=doc.accounts.find(a=>a.id===doc.account)
   const credentialStore=process.platform==='win32'?'dpapi':'keyring'
   return {...doc,limit,confirmed,provider,levels,developerLimit,version,credentialStore,codexAccounts:true,
     operatorUntil:operatorPause(state,doc.account),...view}
 }
 const exportWorkspace=createWorkspaceExport({root:basename(state)==='web'?dirname(state):state,mode:'codex',accounts:()=>profiles(state)})
 function post(path,input){
   if(path==='/workspace-export')return exportWorkspace(input)
   if(path==='/account-import')return importTestProfile(input,state)
   if(path==='/account-switch'){
     // The Python dispatcher takes the same lock before publishing its first status.
     return switchAccount(input,state,account=>!query('/batches',account).batches.some(b=>b.active))
   }
   if(path==='/account-persist')return persistAccount(input,state,account=>{
     const view=query('/batches',account)
     return !view.incomplete&&!view.batches.some(b=>b.active)
   },account=>persistCredential(state,account))
   if(path==='/account-delete')return removeAccount(input,state,account=>{
     const view=query('/batches',account)
     return !view.incomplete&&!view.batches.some(b=>b.active)
   },account=>eraseCodexCredential(state,account))
   if(!/^p[0-9a-f]{32}$/.test(input.account))return null
   if(path==='/limit')return updateLimit(input,state)
   if(path==='/operator-pause')return updateOperatorPause(input,state)
   return null
 }
 return {data,post}
}
