import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {pipe} from './isolation.mjs'
import {fault} from './safety.mjs'

const source=['exec','vault','test-export']
const dest=['exec','-i','target','git','index-pack','--stdin']
const send='process.stdout.write(Buffer.alloc(262144, 97))'
const check='import sys; assert sys.stdin.buffer.read()==b"a"*262144'
// Synthetic bytes, the same Python receiver, and no Docker, model or account.
function fixture({producer=send,consumer=check,alter=s=>s,early=false}={}){
 const calls=[]
 const launch=(_,args,opts)=>{
  const options={...opts,timeout:10000}
  calls.push(args)
  if(args===source)return spawn(process.execPath,['-e',producer],options)
  if(early)return spawn(process.execPath,['-e','process.exit(14)'],options)
  const code=alter(args[7].replace("dir='/tmp'","dir=None"))
  const python=process.platform==='win32'?'python.exe':'python3'
  return spawn(python,['-I','-B','-c',code,python,'-I','-B','-c',consumer],options)
 }
 return {launch,calls}
}
test('transfer verifies a framed binary payload at the receiver once',async()=>{
 const f=fixture()
 await pipe(source,dest,f.launch)
 assert.equal(f.calls.length,2)
})
test('an early reader sees complete local input without premature close',async()=>{
 const f=fixture({consumer:'import sys; assert sys.stdin.buffer.read(1)==b"a"'})
 await pipe(source,['exec','-i','target','tar','-xf','-'],f.launch)
 assert.equal(f.calls.length,2)
})
test('a broken export suppresses the destination command and preserves the source error',async()=>{
 const f=fixture({producer:send+';process.stderr.write("permission denied: sensitive-output");process.exitCode=17',
  consumer:'import sys;sys.exit(99)'})
 await assert.rejects(pipe(source,dest,f.launch),e=>{
  const r=fault(e,'prepare')
  assert.equal(r.code,'TRANSFER_SOURCE')
  assert.equal(r.exit,17)
  assert.equal(r.retryable,false)
  assert.match(r.details,/git_snapshot.*permission_denied.*peerExit=78/)
  assert.doesNotMatch(JSON.stringify(r),/sensitive-output/)
  return true
 })
 assert.equal(f.calls.length,2)
})
test('truncated transfer cannot invoke the consumer',async()=>{
 const f=fixture({alter:s=>s.replace('tail!=','tail[:-1]!='),consumer:'import sys;sys.exit(99)'})
 await assert.rejects(pipe(source,dest,f.launch),{code:'TRANSFER_DESTINATION',exit:78})
 assert.equal(f.calls.length,2)
})
test('surface the receiver failure rather than the stream close, never replay',async()=>{
 const f=fixture({producer:'setTimeout(()=>process.stdout.write(Buffer.alloc(1048576)),50)',early:true})
 await assert.rejects(pipe(source,dest,f.launch),{code:'TRANSFER_DESTINATION',exit:14})
 assert.equal(f.calls.length,2)
})
