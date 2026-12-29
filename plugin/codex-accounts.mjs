import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {unlinkSync,existsSync} from 'node:fs'
import {savePermanent,removePermanent} from './credential_store.mjs'
import {parseProfile} from './profile.mjs'
import {profiles,registerAccount,levels,expireAccounts} from './limits.mjs'

export const accountRoot=join(homedir(),'.pirten-codex','web')
function saveWindows(state,record){
 if(state!==accountRoot)throw Error('dpapi unavailable')
 const helper=join(import.meta.dirname,'../codex/plugins/pirten/scripts/web_vault.py')
 const result=spawnSync('python',['-B',helper],{input:JSON.stringify(record),timeout:15000,
   windowsHide:true,stdio:['pipe','ignore','ignore']})
 if(result.status!==0)throw Error('dpapi unavailable')
 return ()=>unlinkSync(join(state,record.account+'.dpapi'))
}
// Linux keys expire independently of the local account list.
function keyctl(args,input){
 const result=spawnSync('/usr/bin/keyctl',args,{input,encoding:'utf8',timeout:3000,maxBuffer:16384,
   env:{...process.env,LC_ALL:'C'},stdio:['pipe','pipe','pipe']})
 if(result.status!==0){
   const error=Error('keyring unavailable')
   error.missing=/Required key not available|Requested key not available|Key has expired|Key has been revoked/.test(result.stderr||'')
   throw error
 }
 return args[0]==='pipe'?result.stdout:result.stdout.trim()
}
export function importTestProfile({script,name,limit,rev,storage=process.platform==='win32'?'permanent':'temporary'},state,run=keyctl){
 if(!['temporary','permanent'].includes(storage))throw Error('invalid')
 if(!['linux','win32'].includes(process.platform)||typeof name!=='string'||!/^[\p{Script=Han}A-Za-z0-9 ]{1,24}$/u.test(name)||!name.trim()||!levels.includes(limit))throw Error('invalid')
 const {provider,key,actor}=parseProfile(script)
 if(provider==='ws'&&!actor.trim())throw Error('invalid profile')
 const doc=profiles(state)
 if(doc.rev!==rev)throw Error('stale revision')
 if(doc.accounts.some(a=>a.name===name.trim()))throw Error('duplicate name')
 if(doc.accounts.length>=32)throw Error('profile limit')
 const id='p'+randomUUID().replaceAll('-','')
 const windows=process.platform==='win32'
 const expiresAt=storage==='temporary'?Date.now()+21600000:0
 const undo=windows?saveWindows(state,{account:id,provider,key,actor}):storage==='permanent'?savePermanent(state,{account:id,provider,key,actor}):saveLinux(run,id,provider,key,actor)
 try{
   // A direct Linux vault import never created a kernel key. Older accounts
   // and accounts converted from temporary storage still need a keyring check.
   const origin=!windows&&storage==='permanent'?{vaultOnly:true}:{}
   if(!registerAccount({id,name:name.trim(),provider,limit,confirmed:limit,storage,expiresAt,...origin},rev,state))throw Error('not saved')
   return {id,temporary:storage==='temporary',storage,expiresAt}
 }catch(error){
   try{undo()}catch{}
   throw error
 }
}
export function persistCredential(state,account,run=keyctl){
 if(process.platform==='win32'){
   if(!existsSync(join(state,account.id+'.dpapi')))throw Error('dpapi unavailable')
   return ()=>{}
 }
 const serial=run(['search','@u','user','pirten-codex:'+account.id])
 if(!/^[1-9][0-9]*$/.test(serial))throw Error('keyring unavailable')
 const text=run(['pipe',serial]),at=text.indexOf('\n')
 const key=at<0?text:text.slice(0,at),actor=at<0?'':text.slice(at+1)
 return savePermanent(state,{account:account.id,provider:account.provider,key,actor})
}
export function expireCredentials(state=accountRoot){return expireAccounts(state,account=>eraseCodexCredential(state,account))}
export function eraseCodexCredential(state,account,run=keyctl){
 if(!/^p[0-9a-f]{32}$/.test(account.id))throw Error('invalid')
 if(process.platform==='win32'){
   try{unlinkSync(join(state,account.id+'.dpapi'))}catch(error){if(error.code!=='ENOENT')throw error}
   return
 }
 if(account.storage!=='permanent'||account.vaultOnly!==true){
   try{
     const serial=run(['search','@u','user','pirten-codex:'+account.id])
     if(!/^[1-9][0-9]*$/.test(serial))throw Error('keyring unavailable')
     run(['invalidate',serial])
   }catch(error){if(!error.missing)throw error}
 }
 // Keep the permanent copy usable if the keyring could not be reached.
 if(account.storage==='permanent')removePermanent(state,account.id)
}
function saveLinux(run,id,provider,key,actor){
 // A systemd service with a private session must possess the key before changing permissions.
 const label='pirten-codex:'+id
 const serial=run(['padd','user',label,'@s'],provider==='ws'?key+'\n'+actor:key)
 if(!/^[1-9][0-9]*$/.test(serial))throw Error('invalid keyring response')
 try{
   run(['timeout',serial,'21600'])
   run(['setperm',serial,'0x003f0000'])
   run(['link',serial,'@u'])
   run(['unlink',serial,'@s'])
   if(run(['search','@u','user',label])!==serial)throw Error('keyring unavailable')
   return ()=>run(['invalidate',serial])
 }catch(error){
   try{run(['invalidate',serial])}catch{}
   throw error
 }
}
