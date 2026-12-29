import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {unlinkSync} from 'node:fs'
import {profiles,registerAccount,levels} from './limits.mjs'

import {parseProfile} from './profile.mjs'
export {parseProfile}

let importing=false
export async function importProfile({script,name,limit,rev}){
 if(importing||typeof name!=='string'||!/^[\p{Script=Han}A-Za-z0-9 ]{1,24}$/u.test(name)||!name.trim()||!levels.includes(limit))throw Error('invalid')
 const doc=profiles()
 if(doc.rev!==rev||doc.accounts.length>=32)throw Error('unavailable')
 const {provider,key,actor}=parseProfile(script)
 const newId='p'+randomUUID().replaceAll('-','')
 importing=true
 try{
   const id=await new Promise((resolve,reject)=>{
     const proc=spawn(join(homedir(),'.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe'),['-NoProfile','-NonInteractive','-File',join(import.meta.dirname,'protect-profile.ps1')],{windowsHide:true,timeout:15000,stdio:['pipe','pipe','ignore']})
     let answer=''
     proc.stdout.on('data',c=>{answer+=c})
     proc.on('error',reject)
     proc.stdin.on('error',()=>{})
     proc.once('close',code=>code===0?resolve(answer.trim()):reject(Error('protect')))
     proc.stdin.end(JSON.stringify({key,actor,newId,ids:doc.accounts.map(a=>a.id)}))
   })
   if(id!==newId){
     if(!doc.accounts.some(a=>a.id===id&&a.provider===provider))throw Error('conflict')
     return {id,duplicate:true}
   }
   if(!registerAccount({id,name:name.trim(),provider,limit,confirmed:limit},rev)){
     // The helper has just created this specific new file with CreateNew.
     unlinkSync(join(homedir(),'.dsh/state/pirten',newId+'.dpapi'))
     throw Error('not saved')
   }
   return {id,duplicate:false}
 }finally{importing=false}
}
