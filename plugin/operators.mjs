import fs from 'node:fs'
import {join} from 'node:path'
import {locked,policy} from './limits.mjs'

const manualMarker='pirten:operator:no-new-sessions:v1'
const pauseLength=24*60*60*1000
const validAccount=/^(?:original|developer|p[a-f0-9]{32})$/

function validOperatorAccount(account){
 return typeof account==='string'&&validAccount.test(account)
}

function operatorFile(dir,account,until){
 if(!validOperatorAccount(account)||!Number.isSafeInteger(until)||until<=0)throw Error('invalid pause')
 return join(dir,'hold-'+account+'-'+until)
}

function manualFile(path){
 const st=fs.lstatSync(path)
 return st.isFile()&&st.nlink===1&&st.size===manualMarker.length&&fs.readFileSync(path,'utf8')===manualMarker
}

function withOperatorLock(dir,account,fn){
 const path=join(dir,'operator-'+account+'.lock')
 let fd
 try{fd=fs.openSync(path,'wx')}
 catch(e){if(e.code==='EEXIST')throw Error('stale pause');throw e}
 try{return fn()}
 finally{
  fs.closeSync(fd)
  try{fs.unlinkSync(path)}catch(e){if(e.code!=='ENOENT')throw e}
 }
}

export function operatorPause(dir,account){
 const prefix='hold-'+account+'-'
 const now=Date.now()
 let until=0
 let entries
 try{entries=fs.readdirSync(dir)}catch(error){if(error.code==='ENOENT')return 0;throw error}
 for(const name of entries){
  if(!name.startsWith(prefix))continue
  const stamp=Number(name.slice(prefix.length))
  if(!Number.isSafeInteger(stamp)||stamp<=now||stamp<=until)continue
  const path=operatorFile(dir,account,stamp)
  try{if(manualFile(path))until=stamp}
  catch(e){if(e.code!=='ENOENT')throw e}
 }
 return until
}

export function setOperatorPause(dir,account,previous,paused){
 if(typeof paused!=='boolean')throw Error('stale pause')
 if(!validOperatorAccount(account))throw Error('invalid pause')
 return withOperatorLock(dir,account,()=>{
  if(previous!==operatorPause(dir,account))throw Error('stale pause')
  if(paused&&!previous){
   const until=Date.now()+pauseLength
   fs.writeFileSync(operatorFile(dir,account,until),manualMarker,{flag:'wx'})
  }else if(!paused&&previous){
   const file=operatorFile(dir,account,previous)
   try{
    if(!manualFile(file))throw Error('invalid pause')
    fs.unlinkSync(file)
   }catch(e){if(e.code==='ENOENT')throw Error('stale pause');throw e}
  }
  return operatorPause(dir,account)
 })
}

export function updateOperatorPause(input,dir){
 return locked(dir,()=>{
  const current=policy(dir)
  if(input.rev!==current.rev||input.account!==current.account||typeof input.paused!=='boolean')return null
  return {ok:true,operatorUntil:setOperatorPause(dir,current.account,input.until??0,input.paused)}
 })
}
