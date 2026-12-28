import {test} from 'node:test'
import assert from 'node:assert/strict'
import {warmObjects} from './source-sync.mjs'

const SHA='0123456789abcdef0123456789abcdef01234567'
const PROJECT='maa-npu-0123456789ab'
const V='pirten-vault-v2'
const CID='pirten-source-worker'
const ok=project=>`${project} ${SHA}`

function recorder(outputs){
 const calls=[]
 const run=async(...args)=>{
  calls.push({kind:'run',args})
  if(!outputs.length)throw Error('unexpected run')
  const next=outputs.shift()
  if(next instanceof Error)throw next
  return next
 }
 const transfers=[]
 const transfer=async(...args)=>{
  calls.push({kind:'transfer',args})
  transfers.push(args)
  return 'ok'
 }
 return {calls,transfers,run,transfer}
}

test('warmObjects copies verified Git blobs into the target container',async()=>{
 const {calls,transfers,run,transfer}=recorder([ok(PROJECT),''])
 assert.equal(await warmObjects(V,CID,run,transfer),true)
 assert.equal(calls.length,3)
 assert.equal(transfers.length,1)
 assert.equal(calls[0].kind,'run')
 assert.equal(calls[0].args[0],'exec')
 assert.equal(calls[0].args[1],V)
 assert.deepEqual(calls[0].args.slice(2,6),['python3','-I','-B','-c'])
 assert.equal(typeof calls[0].args[6],'string')
 assert.equal(calls[0].args.length,7)
 // The discovery script only trusts clean git checkouts named after their UPSTREAM_SHA.
 assert.match(calls[0].args[6],/maa-npu-\[a-f0-9\]\{12\}/)
 assert.match(calls[0].args[6],/UPSTREAM_SHA/)
 assert.ok(calls[0].args[6].includes("git('status','--porcelain')"))
 assert.ok(calls[0].args[6].includes("(p/'.git').is_symlink()"))
 assert.equal(calls[1].kind,'run')
 assert.deepEqual(calls[1].args,['exec',CID,'git','init','-q','--bare','/tmp/verified-blobs'])
 assert.equal(calls[2].kind,'transfer')
 const [from,to]=transfers[0]
 assert.deepEqual(from.slice(0,4),['exec',V,'sh','-ec'])
 assert.match(from[4],/git ls-tree -r --format="%\(objectname\)" "\$2" \| sort -u \| git pack-objects --stdout/)
 assert.deepEqual(from.slice(5),['sh','/workspace/'+PROJECT,SHA])
 assert.deepEqual(to,['exec','-i',CID,'git','-C','/tmp/verified-blobs','index-pack','--stdin','--strict'])
})

test('warmObjects accepts project names containing only lowercase hex',async()=>{
 const project='maa-npu-abcdef012345'
 const {run,transfer}=recorder([ok(project),''])
 assert.equal(await warmObjects('v','c',run,transfer),true)
})

test('warmObjects rejects malformed discovery output before init or transfer',async()=>{
 for(const output of [
  '',
  ' ',
  `evil ${SHA}`,
  `maa-npu-0123456789a ${SHA}`,
  `maa-npu-0123456789abc ${SHA}`,
  `maa-npu-0123456789AB ${SHA}`,
  `maa-npu-zzzzzzzzzzzz ${SHA}`,
  `maa-npu-0123456789ab ${SHA.slice(0,39)}`,
  `maa-npu-0123456789ab ${SHA.toUpperCase()}`,
  `maa-npu-0123456789ab ${SHA}a`,
  'maa-npu-0123456789ab',
  `maa-npu-0123456789ab\n${SHA}`,
  ` ${PROJECT} ${SHA}`,
  `../maa-npu-0123456789ab ${SHA}`,
 ]){
  const {calls,transfers,run,transfer}=recorder([output])
  assert.equal(await warmObjects(V,CID,run,transfer),false,JSON.stringify(output))
  assert.equal(calls.length,1,'only the discovery command may run for '+JSON.stringify(output))
  assert.equal(transfers.length,0)
  assert.deepEqual(calls[0].args.slice(0,5),['exec',V,'python3','-I','-B'])
 }
})

test('warmObjects propagates discovery, init and transfer failures without further calls',async()=>{
 {
  const {calls,transfers,run,transfer}=recorder([Error('docker unavailable')])
  await assert.rejects(warmObjects(V,CID,run,transfer),/docker unavailable/)
  assert.equal(calls.length,1)
  assert.equal(transfers.length,0)
 }
 {
  const {calls,transfers,run,transfer}=recorder([ok(PROJECT),Error('init failed')])
  await assert.rejects(warmObjects(V,CID,run,transfer),/init failed/)
  assert.equal(calls.length,2)
  assert.equal(transfers.length,0)
 }
 {
  const run=async()=>ok(PROJECT)
  const transfer=async()=>{throw Error('transfer failed')}
  await assert.rejects(warmObjects(V,CID,run,transfer),/transfer failed/)
 }
})
