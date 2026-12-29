import fs from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {randomUUID} from 'node:crypto'

export const developerLimit=32
export const levels=[1,2,4,8,16,32]
const root=join(homedir(),'.dsh/state/pirten')
export const validId=id=>/^(?:original|developer|p[0-9a-f]{32})$/.test(id)
export function profiles(dir=root){
 const path=join(dir,'limits.json')
 const item=fs.existsSync(path)?JSON.parse(fs.readFileSync(path,'utf8')):{limit:2,confirmed:2,rev:0}
 const account=item.account??'original'
 const accounts=item.accounts??[
  {id:'original',name:'原账户',provider:'free',limit:item.limit,confirmed:item.confirmed},
  {id:'developer',name:'开发者计划',provider:'ws',limit:2,confirmed:2}]
 if(!Number.isSafeInteger(item.rev)||!Array.isArray(accounts)||!accounts.some(a=>a.id===account)||
   accounts.some(a=>!validId(a.id)||!['free','ws'].includes(a.provider)||!levels.includes(a.limit)||!levels.includes(a.confirmed)||a.limit>a.confirmed||typeof a.name!=='string'))throw Error('invalid policy')
 for(const a of accounts){
  if(a.storage!==undefined&&!['temporary','permanent'].includes(a.storage)||
    a.expiresAt!==undefined&&(!Number.isSafeInteger(a.expiresAt)||a.expiresAt<0)||
    a.storage==='temporary'&&!(a.expiresAt>0)||a.storage==='permanent'&&a.expiresAt!==0)throw Error('invalid policy')
 }
 return {account,rev:item.rev,accounts:accounts.map(({id,name,provider,limit,confirmed,storage,expiresAt,vaultOnly})=>
  ({id,name,provider,limit,confirmed,...(storage?{storage,expiresAt}:{}),
    ...(storage==='permanent'&&vaultOnly===true?{vaultOnly:true}:{})}))}
}
export function policy(dir=root){
 const {account,rev,accounts}=profiles(dir)
 const {provider,limit,confirmed}=accounts.find(a=>a.id===account)
 return {limit,confirmed,rev,account,provider}
}
function save(doc,dir){
 const tmp=join(dir,randomUUID()+'.tmp')
 const {limit,confirmed,provider}=doc.accounts.find(a=>a.id===doc.account)
 const rev=doc.rev+1
 try{
   fs.writeFileSync(tmp,JSON.stringify({...doc,limit,confirmed,rev}),{flag:'wx'})
   fs.renameSync(tmp,join(dir,'limits.json'))
 }finally{try{fs.unlinkSync(tmp)}catch(error){if(error.code!=='ENOENT')throw error}}
 return {limit,confirmed,provider,account:doc.account,rev}
}
export function registerAccount(item,rev,dir=root){
 return locked(dir,()=>{
  const doc=profiles(dir)
  if(!validId(item.id)||doc.accounts.some(a=>a.id===item.id||a.name===item.name)||doc.accounts.length>=32||doc.rev!==rev)return null
  doc.accounts.push(item)
  return save(doc,dir)
 })
}
export function activeEmergencyCount(dir,now=Date.now()){
 const path=join(dir,'emergency')
 let entries,count=0
 try{entries=fs.readdirSync(path,{withFileTypes:true})}catch(e){if(e.code==='ENOENT')return 0;throw e}
 for(const entry of entries){
  if(!entry.isFile()||!entry.name.endsWith('.json'))continue
  let record
  try{record=JSON.parse(fs.readFileSync(join(path,entry.name),'utf8'))}catch{continue}
  if(!record||typeof record!=='object'||Array.isArray(record))continue
  if((record.phase==='reserved'||record.phase==='launched')&&
    Number.isFinite(record.createdAt)&&now-record.createdAt<45*60*1000)count++
 }
 return count
}
export function switchAccount({id,rev},dir=root,canSwitch=()=>true){
 return locked(dir,()=>{
  const doc=profiles(dir)
  if(doc.rev!==rev||!doc.accounts.some(a=>a.id===id)||seats(dir).length||fs.existsSync(join(dir,'active')))return null
  if(fs.readdirSync(dir).some(name=>/^[a-f0-9]{64}$/.test(name)&&fs.existsSync(join(dir,name,'plan.json'))&&!fs.existsSync(join(dir,name,'outcome.json'))))return null
  if(activeEmergencyCount(dir)>0||!canSwitch(doc.account))return null
  doc.account=id
  return save(doc,dir)
 })
}
export function persistAccount({id,rev,confirm},dir=root,canChange=()=>true,store=()=>()=>{}){
 return locked(dir,()=>{
   const doc=profiles(dir),account=doc.accounts.find(a=>a.id===id)
   if(confirm!==true||!/^p[0-9a-f]{32}$/.test(id)||doc.rev!==rev||!account||seats(dir).length||
     fs.existsSync(join(dir,'active'))||activeEmergencyCount(dir)>0||!canChange(id))return null
   if(fs.readdirSync(dir).some(name=>/^[a-f0-9]{64}$/.test(name)&&fs.existsSync(join(dir,name,'plan.json'))&&!fs.existsSync(join(dir,name,'outcome.json'))))return null
   if(account.storage==='permanent')return {persisted:true,...policy(dir)}
   if(account.storage==='temporary'&&account.expiresAt<=Date.now())return null
   const undo=store(account)
   try{
     account.storage='permanent';account.expiresAt=0
     return {persisted:true,...save(doc,dir)}
   }catch(error){try{undo()}catch{};throw error}
 })
}
export function expireAccounts(dir,erase,now=Date.now()){
 return locked(dir,()=>{
   let expired=0
   for(const account of profiles(dir).accounts){
     if(account.storage!=='temporary'||account.expiresAt>now)continue
     erase(account)
     expired++
   }
   return expired
 })
}
export function removeAccount({id,rev,confirm},dir=root,canRemove=()=>true,erase=()=>{}){
 return locked(dir,()=>{
   const doc=profiles(dir)
   if(confirm!==true||!/^p[0-9a-f]{32}$/.test(id)||doc.rev!==rev||!doc.accounts.some(a=>a.id===id)||
     seats(dir).length||fs.existsSync(join(dir,'active'))||activeEmergencyCount(dir)>0)return null
   if(fs.readdirSync(dir).some(name=>/^[a-f0-9]{64}$/.test(name)&&fs.existsSync(join(dir,name,'plan.json'))&&!fs.existsSync(join(dir,name,'outcome.json'))))return null
   if(!canRemove(id))return null
   const fallback=doc.accounts.find(a=>a.id!==id)
   if(!fallback)return null
   erase(doc.accounts.find(a=>a.id===id))
   doc.accounts=doc.accounts.filter(a=>a.id!==id)
   if(doc.account===id)doc.account=doc.accounts.some(a=>a.id==='original')?'original':fallback.id
   return {deleted:true,id,...save(doc,dir)}
 })
}
export function bindBatch(scope,fn,dir=root){
 return locked(dir,()=>{
   const current=policy(dir)
   if(scope.account!==current.account||scope.provider!==current.provider)return null
   fn()
   return true
 })
}
export function locked(dir,fn){
 fs.mkdirSync(dir,{recursive:true})
 const path=join(dir,'limits.lock')
 let fd
 try{fd=fs.openSync(path,'wx')}catch(e){if(e.code==='EEXIST')return null;throw e}
 try{return fn()}finally{fs.closeSync(fd);fs.unlinkSync(path)}
}
export function updateLimit({limit,rev,confirmQuota,account},dir=root){
 return locked(dir,()=>{
   const old=policy(dir)
   if((account!==undefined&&account!==old.account)||!levels.includes(limit)||rev!==old.rev||limit>old.confirmed&&confirmQuota!==limit)return null
   const doc=profiles(dir)
   const a=doc.accounts.find(item=>item.id===old.account)
   if(a.id==='developer'&&limit>developerLimit)return null
   if(activeEmergencyCount(dir)>limit)return null
   a.limit=limit
   a.confirmed=Math.max(a.confirmed,limit)
   return save(doc,dir)
 })
}
export function seats(dir=root){
 return fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>/^seat-([0-9]|[12][0-9]|3[01])$/.test(f)):[]
}
export function acquireSeat(id,dir=root){
 if(!/^[a-f0-9]{64}$/.test(id))throw Error('bad batch')
 return locked(dir,()=>{
   const used=seats(dir)
   if(used.length>=policy(dir).limit)return null
   let n=0
   while(used.includes('seat-'+n))n++
   const path=join(dir,'seat-'+n)
   fs.writeFileSync(path,id,{flag:'wx'})
   return path
 })
}
export function freeSeat(path,id){
 if(fs.readFileSync(path,'utf8')!==id)throw Error('seat owner mismatch')
 fs.unlinkSync(path)
}
