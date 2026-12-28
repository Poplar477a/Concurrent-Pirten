import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {unlinkSync} from 'node:fs'
import {profiles,registerAccount,levels} from './limits.mjs'

function one(values){
 if(new Set(values).size!==1)throw Error('invalid profile')
 return values[0]
}
export function parseProfile(script){
 if(typeof script!=='string'||Buffer.byteLength(script)>131072||script.includes('\0'))throw Error('format')
 const body=script.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n')
 const find=regex=>Array.from(body.matchAll(regex),m=>m[2])
 const endpoints=find(/^[ \t]*(?:export[ \t]+)?(?:BASE_URL|OPENAI_BASE_URL|base_url)[ \t]*=[ \t]*(['"])(https?:\/\/[^'"\s]+)\1[ \t]*$/gm)
 const endpoint=one(endpoints.map(x=>x.replace(/\/$/,'')))
 const provider=endpoint==='https://api.pirten.com'?'ws':endpoint==='https://free.pirten.com/v1'?'free':null
 if(!provider)throw Error('unsupported endpoint')
 if(/^\s*(?:export[ \t]+)?(?:BASE_URL|OPENAI_BASE_URL|API_KEY|OPENAI_API_KEY)[ \t]*=[ \t]*[^'\"\s]/m.test(body))throw Error('nonliteral assignment')
 const keys=find(/^[ \t]*(?:export[ \t]+)?(?:API_KEY|OPENAI_API_KEY|experimental_bearer_token)[ \t]*=[ \t]*(['"])([a-zA-Z0-9._-]{12,512})\1[ \t]*$/gm)
 const key=one(keys)
 const actors=find(/["']x-openai-actor-authorization["'][ \t]*=[ \t]*(['"])([a-zA-Z0-9._+ /=-]{1,4096})\1/gi)
 const actor=provider==='ws'?one(actors):''
 if(provider==='free'&&actors.length)throw Error('unexpected actor')
 return {provider,key,actor}
}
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
