import fs from 'node:fs'
import {join,resolve} from 'node:path'
import {spawn} from 'node:child_process'

const codes=new Set(['EXPORT_EVIDENCE','EXPORT_SLOT','EXPORT_BATCH','EXPORT_SCOPE','EXPORT_NOT_BLOCKED',
 'EXPORT_NOT_SEALED','EXPORT_CONTAINER_UNAVAILABLE','EXPORT_UNSAFE_PATH','EXPORT_DUPLICATE','EXPORT_SIZE_LIMIT',
 'EXPORT_TRUNCATED','EXPORT_COPY_FAILED','EXPORT_FAILED','EXPORT_BUSY'])
export function createWorkspaceExport({root,mode,accounts,launch=spawn}){
 let busy=false
 return async input=>{
  const doc=accounts()
  if(!input||typeof input!=='object'||Array.isArray(input)||
     Object.keys(input).sort().join(',')!=='account,batch,confirm,rev,slot'||
     input.confirm!==true||input.account!==doc.account||input.rev!==doc.rev||
     typeof input.batch!=='string'||typeof input.slot!=='string')throw Error('EXPORT_SCOPE')
  if(busy)throw Error('EXPORT_BUSY')
  busy=true
  try{
   return await new Promise((done,reject)=>{
    const child=launch(process.platform==='win32'?'python':'python3',
     ['-I','-B',join(import.meta.dirname,'workspace_export.py')],{windowsHide:true,stdio:['pipe','pipe','ignore']})
    let output='',settled=false
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);error?reject(error):done(value)}
    const timer=setTimeout(()=>{child.kill();finish(Error('EXPORT_FAILED'))},120000)
    child.once('error',()=>finish(Error('EXPORT_FAILED')))
    child.stdin.on('error',()=>{})
    child.stdout.on('data',bytes=>{
     if(output.length+bytes.length>8192){child.kill();finish(Error('EXPORT_FAILED'))}
     else output+=bytes.toString('utf8')
    })
    child.once('close',code=>{
     try{
      const result=JSON.parse(output)
      if(code!==0)throw Error(codes.has(result.error)?result.error:'EXPORT_FAILED')
      if(!/^Pirten-blocked-task(?:[1-9]|[12][0-9]|3[0-2])-[a-f0-9]{32}\.tar\.gz$/.test(result.name)||
         result.file!==join(resolve(root),'exports',result.name)||!Number.isSafeInteger(result.size)||result.size<=0||
         !/^[a-f0-9]{64}$/.test(result.sha256))throw Error('EXPORT_FAILED')
      const stat=fs.lstatSync(result.file)
      if(!stat.isFile()||stat.nlink!==1||stat.size!==result.size)throw Error('EXPORT_FAILED')
      const current=accounts()
      if(current.account!==doc.account||current.rev!==doc.rev){
       fs.unlinkSync(result.file)
       throw Error('EXPORT_SCOPE')
      }
      finish(null,{download:result})
     }catch(error){finish(Error(codes.has(error.message)?error.message:'EXPORT_FAILED'))}
    })
    child.stdin.end(JSON.stringify({root:resolve(root),mode,account:input.account,batch:input.batch,slot:input.slot}))
   })
  }finally{busy=false}
 }
}
