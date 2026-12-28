import fs from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {z} from 'zod'

const maxBytes=64*1024
export const validBatch=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
export const validSlot=value=>typeof value==='string'&&/^[a-z][a-z0-9_-]{0,31}$/.test(value)
const count=z.number().int().nonnegative().safe()
const commit=z.string().regex(/^[a-f0-9]{40}$/)
const sha256=z.string().regex(/^[a-f0-9]{64}$/)
// Keep the same allowlist on both sides of the file boundary. A run record
// can also contain paths, session IDs and other details that don't belong here.
const schema=z.object({
 version:z.literal(1),batch:z.string(),slot:z.string(),runId:z.string().regex(/^[a-f0-9]{32}$/),
 finishedAt:count,updatedAt:count.optional(),exit:z.literal(0),
 callsBefore:count,callsAfter:count,peakBefore:count.optional(),peakAfter:count,
 commitBefore:commit,commitAfter:commit,commitsAdded:count,
 outsideFiles:z.tuple([]),sessionPreserved:z.literal(true),handoffUpdated:z.boolean().nullable(),
 handoffSha256:sha256.optional(),
 packagedBudgetSha256:sha256.nullish(),containerBudgetSha256:sha256.nullish(),
 budgetStage:z.enum(['normal','warn','finish','handoff','commit','stop','invalid']).optional()
}).refine(data=>data.callsAfter>=data.callsBefore)

function normalize(batch,slot,value){
 if(value?.batch!==batch||value.slot!==slot)return null
 const result=schema.safeParse(value)
 if(!result.success)return null
 const data=result.data
 data.updatedAt??=data.finishedAt
 return data
}

function batchDir(state,batch,slot){
 if(!validBatch(batch)||!validSlot(slot))return null
 const dir=join(state,batch)
 return fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()?dir:null
}

export function writeSidecar(state,batch,slot,data){
 try{
  const dir=batchDir(state,batch,slot)
  if(!dir)return null
  const summary=normalize(batch,slot,{version:1,batch,slot,...data})
  if(!summary)return null
  const file=join(dir,slot+'.emergency.json')
  const old=fs.lstatSync(file,{throwIfNoEntry:false})
  if(old&&!old.isFile())return null
  const tmp=file+'.'+randomUUID()+'.tmp'
  const fd=fs.openSync(tmp,'wx',0o600)
  try{
   try{fs.writeFileSync(fd,JSON.stringify(summary));fs.fsyncSync(fd)}
   finally{fs.closeSync(fd)}
   fs.renameSync(tmp,file)
  }catch{
   try{fs.unlinkSync(tmp)}catch{}
   return null
  }
  try{
   const directory=fs.openSync(dir,'r')
   try{fs.fsyncSync(directory)}finally{fs.closeSync(directory)}
  }catch{} // Directory fsync is unavailable on some platforms.
  return summary
 }catch{return null}
}

export function readSidecar(state,batch,slot){
 try{
  const dir=batchDir(state,batch,slot)
  if(!dir)return null
  const file=join(dir,slot+'.emergency.json')
  const old=fs.lstatSync(file,{throwIfNoEntry:false})
  if(!old?.isFile()||old.size>maxBytes)return null
  const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fs.constants
  const fd=fs.openSync(file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
  try{
   const stat=fs.fstatSync(fd)
   if(!stat.isFile()||stat.dev!==old.dev||stat.ino!==old.ino||stat.size>maxBytes)return null
   // Bound the read even if a file grows after fstat.
   const bytes=Buffer.alloc(stat.size+1)
   let offset=0
   while(offset<bytes.length){
    const n=fs.readSync(fd,bytes,offset,bytes.length-offset,null)
    if(!n)break
    offset+=n
   }
   if(offset!==stat.size)return null
   const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset))
   return normalize(batch,slot,JSON.parse(text))
  }finally{fs.closeSync(fd)}
 }catch{return null}
}
