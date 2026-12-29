import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {unlinkSync,existsSync} from 'node:fs'
import {profiles,registerAccount,levels,removeAccount,expireAccounts,persistAccount} from './limits.mjs'

import {parseProfile} from './profile.mjs'
export {parseProfile}

export function persistProfile(input,state){
 return persistAccount(input,state,account=>existsSync(join(state,account+'.dpapi')))
}
export function expireProfileCredentials(state){
 return expireAccounts(state,account=>{
   try{unlinkSync(join(state,account.id+'.dpapi'))}catch(error){if(error.code!=='ENOENT')throw error}
 })
}
export function deleteProfile(input,state){
 return removeAccount(input,state,()=>!importing,account=>{
   try{unlinkSync(join(state,account.id+'.dpapi'))}catch(error){if(error.code!=='ENOENT')throw error}
 })
}
let importing=false
export async function importProfile({script,name,limit,rev,storage='permanent'}){
 if(!['temporary','permanent'].includes(storage))throw Error('invalid')
 if(importing||typeof name!=='string'||!/^[\p{Script=Han}A-Za-z0-9 ]{1,24}$/u.test(name)||!name.trim()||!levels.includes(limit))throw Error('invalid')
 const doc=profiles()
 if(doc.rev!==rev||doc.accounts.length>=32)throw Error('unavailable')
 const {provider,key,actor}=parseProfile(script)
 const newId='p'+randomUUID().replaceAll('-','')
 const expiresAt=storage==='temporary'?Date.now()+21600000:0
 importing=true
 try{
   const id=await new Promise((resolve,reject)=>{
     const proc=spawn(join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe'),['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'protect-profile.ps1')],{windowsHide:true,timeout:15000,stdio:['pipe','pipe','ignore']})
     let answer=''
     proc.stdout.on('data',c=>{answer+=c})
     proc.on('error',reject)
     proc.stdin.on('error',()=>{})
     proc.once('close',code=>code===0?resolve(answer.trim()):reject(Error('protect')))
     proc.stdin.end(JSON.stringify({key,actor,newId,ids:doc.accounts.filter(a=>(a.storage??'permanent')===storage&&(!a.expiresAt||a.expiresAt>Date.now())).map(a=>a.id)}))
   })
   if(id!==newId){
     if(!doc.accounts.some(a=>a.id===id&&a.provider===provider))throw Error('conflict')
     return {id,duplicate:true}
   }
   try{
     if(!registerAccount({id,name:name.trim(),provider,limit,confirmed:limit,storage,expiresAt},rev))throw Error('not saved')
   }catch(error){
     // The helper exclusively created this new, unregistered credential file.
     try{unlinkSync(join(homedir(),'.dsh/state/pirten',newId+'.dpapi'))}catch{}
     throw error
   }
   return {id,duplicate:false,temporary:storage==='temporary',storage,expiresAt}
 }finally{importing=false}
}
