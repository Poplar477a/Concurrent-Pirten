import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readScript,terminalText} from './terminal-input.mjs'

function temp(t){
 const dir=fs.mkdtempSync(join(tmpdir(),'terminal-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 return dir
}

function rejected(path){
 assert.throws(()=>readScript(path),error=>{
  assert.equal(error.message,'format')
  assert.equal(error.cause,undefined)
  assert.deepEqual(Object.keys(error),[])
  return true
 })
}

test('readScript strips only the initial BOM and preserves Windows text verbatim',t=>{
 const path=join(temp(t),'示例 文件.SH')
 const text='  示例🙂\r\n\r\n\ufeff占位符\ufffd  \r\n'
 fs.writeFileSync(path,'\ufeff'+text)
 assert.equal(readScript(path),text)
})

test('readScript counts bytes including the BOM at the 128 KiB boundary',t=>{
 const path=join(temp(t),'limit.sh')
 const limit=128*1024
 const text='例'.repeat(Math.floor((limit-3)/3))+'ab'
 assert.equal(Buffer.byteLength('\ufeff'+text),limit)
 fs.writeFileSync(path,'\ufeff'+text)
 assert.equal(readScript(path),text)
 fs.appendFileSync(path,'x')
 rejected(path)
 fs.writeFileSync(path,'x')
 assert.equal(readScript(path),'x')
})

test('readScript rejects empty, NUL and malformed UTF-8 without exposing data',t=>{
 const path=join(temp(t),'invalid.sh')
 for(const value of ['', '\ufeff', ' \r\n', '示例\0占位符', Buffer.from([0xc0,0xaf]),
  Buffer.from([0xed,0xa0,0x80]), Buffer.from([0x61,0xe4,0xb8])]){
  fs.writeFileSync(path,value)
  rejected(path)
 }
})

test('readScript rejects invalid arguments, missing paths, wrong extensions and directories',t=>{
 const dir=temp(t)
 const valid=join(dir,'valid.sh')
 const file=join(dir,'example.sh.txt')
 const folder=join(dir,'folder.sh')
 fs.writeFileSync(valid,'示例')
 fs.writeFileSync(file,'示例')
 fs.mkdirSync(folder)
 for(const value of [undefined,null,0,{},[],file,folder,join(dir,'missing.sh'),file+'\0.sh',
  Buffer.from(valid),{toString:()=>valid}])rejected(value)
 if(process.platform==='win32'){
  const stat=t.mock.method(fs,'lstatSync')
  rejected(file+':placeholder.sh')
  assert.equal(stat.mock.callCount(),0)
 }
})

test('readScript rejects a symbolic link to a valid file',t=>{
 const dir=temp(t)
 const file=join(dir,'source.sh')
 const link=join(dir,'link.sh')
 fs.writeFileSync(file,'示例')
 try{fs.symlinkSync(file,link,'file')}catch(error){
  if(process.platform==='win32'&&error.code==='EPERM')return t.skip('Windows disallows symlink creation')
  throw error
 }
 rejected(link)
})

test('readScript rejects a Unix socket before opening it',{skip:process.platform==='win32'},async t=>{
 const path=join(temp(t),'socket.sh')
 if(Buffer.byteLength(path)>=104)return t.skip('Socket path too long')
 const socket=createServer()
 socket.listen(path)
 try{
  await once(socket,'listening')
  rejected(path)
 }finally{socket.close()}
})

test('readScript verifies the open file even when the replacement has the same size',t=>{
 const dir=temp(t)
 const path=join(dir,'first.sh')
 const other=join(dir,'second.sh')
 fs.writeFileSync(path,'a')
 fs.writeFileSync(other,'b')
 const open=fs.openSync
 t.mock.method(fs,'openSync',(_,flags)=>open(other,flags))
 rejected(path)
})

test('readScript handles short reads and detects growth after the size check',t=>{
 const path=join(temp(t),'change.sh')
 fs.writeFileSync(path,'示例')
 const read=fs.readSync
 t.mock.method(fs,'readSync',(fd,buf,offset)=>read(fd,buf,offset,1,null))
 assert.equal(readScript(path),'示例')
 const stat=fs.fstatSync
 t.mock.method(fs,'fstatSync',(...args)=>{
  const before=stat(...args)
  fs.appendFileSync(path,'x')
  return before
 })
 rejected(path)
})

test('terminalText keeps multiline Chinese and normalizes CRLF without trimming',()=>{
 const text='  任务书🙂\n\n## 1. 交接\n[示例]  \n'
 assert.equal(terminalText(text),text)
 assert.equal(terminalText(text.replaceAll('\n','\r\n')),text)
 assert.equal(terminalText('甲\0\x07\b\t\r\x1f\x7f\x80\x85\x9c乙'),'甲乙')
 assert.equal(terminalText('甲\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069乙'),'甲乙')
 for(const value of [null,undefined,{},42])assert.equal(terminalText(value),'')
})

test('terminalText strips styling, cursor and device queries and short ESC sequences',()=>{
 const text='\x1b[38;5;11m中文\x1b[0m\x1b[6n\x9b?25l\x1b[>c\n\x1b(B第二行\x1b7\x1b#8\x1b[!p'
 assert.equal(terminalText(text),'中文\n第二行')
 assert.equal(terminalText('末尾\x1b[31;'),'末尾')
})

test('terminalText strips OSC, DCS, SOS, PM and APC payloads in both encodings',()=>{
 const link='\x1b]8;;placeholder\x1b\\文字\x1b]8;;\x1b\\'
 assert.equal(terminalText(link+'\x1b]52;c;placeholder\x07\x9d10;?\x9c'),'文字')
 for(const start of ['\x1bP','\x1bX','\x1b^','\x1b_','\x90','\x98','\x9e','\x9f']){
  assert.equal(terminalText('前'+start+'占位\x07\n内容\x1b\\后'),'前后')
 }
 assert.equal(terminalText('已保留\x1b]52;c;未结束'),'已保留')
})
