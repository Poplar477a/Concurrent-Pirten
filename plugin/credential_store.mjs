// User-local Linux credential storage. The master key and ciphertext stay outside repositories.
import fs from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto'

const accountPattern=/^p[0-9a-f]{32}$/
const options=fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0)|(fs.constants.O_NONBLOCK||0)
function validate(account,provider){
 if(!accountPattern.test(account)||!['free','ws'].includes(provider))throw Error('credential store unavailable')
}
function recordCheck(record,account,provider){
 validate(account,provider)
 if(!record||Object.keys(record).sort().join(',')!=='account,actor,key,provider'||record.account!==account||record.provider!==provider||
   typeof record.key!=='string'||!/^[A-Za-z0-9._-]{12,512}$/.test(record.key)||typeof record.actor!=='string'||
   (provider==='free'?record.actor!=='':!record.actor.trim()||!/^[A-Za-z0-9._+ /=-]{1,4096}$/.test(record.actor)))throw Error('credential store unavailable')
 return record
}
function directory(root){
 if(process.platform!=='linux')throw Error('credential store unavailable')
 root=resolve(root)
 fs.mkdirSync(root,{recursive:true,mode:0o700})
 if(fs.realpathSync(root)!==root)throw Error('credential store unavailable')
 const stat=fs.lstatSync(root)
 if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077))throw Error('credential store unavailable')
 return root
}
function readPrivate(file,max){
 const fd=fs.openSync(file,options)
 try{
   const stat=fs.fstatSync(fd)
   if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o077)||stat.size>max)throw Error('credential store unavailable')
   const raw=Buffer.alloc(stat.size+1)
   let size=0
   while(size<raw.length){const n=fs.readSync(fd,raw,size,raw.length-size,null);if(!n)break;size+=n}
   if(size!==stat.size)throw Error('credential store unavailable')
   return raw.subarray(0,size)
 }finally{fs.closeSync(fd)}
}
function createPrivate(file,raw){
 const fd=fs.openSync(file,'wx',0o600)
 try{fs.writeFileSync(fd,raw);fs.fsyncSync(fd)}
 catch(error){try{fs.unlinkSync(file)}catch{};throw error}
 finally{fs.closeSync(fd)}
}
function master(root,create){
 const file=join(root,'vault.key')
 if(create){
   try{createPrivate(file,randomBytes(32))}catch(error){if(error.code!=='EEXIST')throw error}
 }
 const key=readPrivate(file,32)
 if(key.length!==32)throw Error('credential store unavailable')
 return key
}
export function savePermanent(root,record){
 recordCheck(record,record?.account,record?.provider)
 root=directory(root)
 const key=master(root,true)
 try{
   const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,nonce)
   cipher.setAAD(Buffer.from(record.account+'\n'+record.provider))
   const data=Buffer.concat([cipher.update(JSON.stringify(record),'utf8'),cipher.final()])
   const envelope={version:1,nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')}
   createPrivate(join(root,record.account+'.vault'),Buffer.from(JSON.stringify(envelope)))
 }finally{key.fill(0)}
 return ()=>removePermanent(root,record.account)
}
export function loadPermanent(root,account,provider){
 validate(account,provider)
 root=directory(root)
 const envelope=JSON.parse(readPrivate(join(root,account+'.vault'),16384).toString('utf8'))
 if(envelope?.version!==1||Object.keys(envelope).sort().join(',')!=='data,nonce,tag,version'||
   !['nonce','tag','data'].every(k=>typeof envelope[k]==='string'&&/^[A-Za-z0-9+/]*={0,2}$/.test(envelope[k])))throw Error('credential store unavailable')
 const nonce=Buffer.from(envelope.nonce,'base64'),tag=Buffer.from(envelope.tag,'base64')
 if(nonce.length!==12||tag.length!==16)throw Error('credential store unavailable')
 const key=master(root,false)
 try{
   const cipher=createDecipheriv('aes-256-gcm',key,nonce)
   cipher.setAAD(Buffer.from(account+'\n'+provider));cipher.setAuthTag(tag)
   const raw=Buffer.concat([cipher.update(Buffer.from(envelope.data,'base64')),cipher.final()])
   try{return recordCheck(JSON.parse(raw.toString('utf8')),account,provider)}finally{raw.fill(0)}
 }finally{key.fill(0)}
}
export function removePermanent(root,account){
 validate(account,'free')
 root=directory(root)
 const file=join(root,account+'.vault')
 try{
   // Unlink only this directory entry. Never follow a replaced link during deletion.
   if(!fs.lstatSync(file).isFile()||fs.lstatSync(file).nlink!==1)throw Error('credential store unavailable')
   fs.unlinkSync(file)
 }catch(error){if(error.code!=='ENOENT')throw error}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
   const chunks=[]
   let size=0
   for await(const chunk of process.stdin){size+=chunk.length;if(size>16384)throw Error();chunks.push(chunk)}
   const request=JSON.parse(Buffer.concat(chunks).toString('utf8'))
   if(!request||Object.keys(request).sort().join(',')!=='account,provider,root'||typeof request.root!=='string')throw Error()
   process.stdout.write(JSON.stringify(loadPermanent(request.root,request.account,request.provider)))
 }catch{process.exitCode=1}
}
