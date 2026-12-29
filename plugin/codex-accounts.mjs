import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {unlinkSync} from 'node:fs'
import {parseProfile} from './profile.mjs'
import {profiles,registerAccount,levels} from './limits.mjs'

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
 const result=spawnSync('/usr/bin/keyctl',args,{input,encoding:'utf8',timeout:3000,stdio:['pipe','pipe','ignore']})
 if(result.status!==0)throw Error('keyring unavailable')
 return result.stdout.trim()
}
export function importTestProfile({script,name,limit,rev},state,run=keyctl){
 if(!['linux','win32'].includes(process.platform)||typeof name!=='string'||!/^[\p{Script=Han}A-Za-z0-9 ]{1,24}$/u.test(name)||!name.trim()||!levels.includes(limit))throw Error('invalid')
 const {provider,key,actor}=parseProfile(script)
 if(provider==='ws'&&!actor.trim())throw Error('invalid profile')
 const doc=profiles(state)
 if(doc.rev!==rev)throw Error('stale revision')
 if(doc.accounts.some(a=>a.name===name.trim()))throw Error('duplicate name')
 if(doc.accounts.length>=32)throw Error('profile limit')
 const id='p'+randomUUID().replaceAll('-','')
 const windows=process.platform==='win32'
 const undo=windows?saveWindows(state,{account:id,provider,key,actor}):saveLinux(run,id,provider,key,actor)
 try{
   if(!registerAccount({id,name:name.trim(),provider,limit,confirmed:limit},rev,state))throw Error('not saved')
   return {id,temporary:!windows}
 }catch(error){
   try{undo()}catch{}
   throw error
 }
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
