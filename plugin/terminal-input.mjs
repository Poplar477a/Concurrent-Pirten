import fs from 'node:fs'
import {parse} from 'node:path'

const maxBytes=128n*1024n
const {O_RDONLY,O_NOFOLLOW=0,O_NONBLOCK=0}=fs.constants

function readFile(path){
 if(typeof path!=='string'||!path.isWellFormed()||!/[.]sh$/i.test(path))return ''
 // A Windows stream name can give a different file an apparent .sh suffix.
 if(process.platform==='win32'&&path.slice(parse(path).root.length).includes(':'))return ''
 const before=fs.lstatSync(path,{bigint:true})
 if(!before.isFile()||before.size===0n||before.size>maxBytes)return ''

 const fd=fs.openSync(path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
 try{
  const file=fs.fstatSync(fd,{bigint:true})
  if(!file.isFile()||file.dev!==before.dev||file.ino!==before.ino||file.size!==before.size)return ''
  // Read one extra byte to detect growth without following an unbounded writer.
  const bytes=Buffer.alloc(Number(file.size)+1)
  let used=0
  while(used<bytes.length){
   const n=fs.readSync(fd,bytes,used,bytes.length-used,null)
   if(!n)break
   used+=n
  }
  if(used!==bytes.length-1)return ''
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,used))
 }finally{fs.closeSync(fd)}
}

export function readScript(path){
 try{
  const text=readFile(path)
  if(text.trim()&&!text.includes('\0'))return text
 }catch{
  // File system and decoder errors must never reach the display.
 }
 throw Error('format')
}

// Only OSC accepts BEL as well as ST. DCS, SOS, PM and APC run through ST.
const strings=/(?:\x1b\]|\x9d).*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f]).*?(?:\x1b\\|\x9c|$)/gs
// CSI (7-bit and C1), then short ESC sequences.
const escapes=/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?/g
const controls=/(?!\n)[\p{Cc}\p{Bidi_Control}]/gu

export function terminalText(text){
 if(typeof text!=='string')return ''
 return text.replace(strings,'').replace(escapes,'').replace(controls,'')
}
