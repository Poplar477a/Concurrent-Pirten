import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {savePermanent,loadPermanent,removePermanent} from './credential_store.mjs'
import {importTestProfile,eraseCodexCredential,persistCredential} from './codex-accounts.mjs'
import {profiles,removeAccount,switchAccount,persistAccount} from './limits.mjs'
const linux={skip:process.platform!=='linux'}
const account='p'+'a'.repeat(32),other='p'+'b'.repeat(32)
const key='fixture_key_12',actor='fixture actor'
function scratch(t){
 const root=fs.mkdtempSync(join(tmpdir(),'pirten-vault-'))
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
 return root
}
function record(id=account,provider='ws'){return {account:id,provider,key,actor:provider==='ws'?actor:''}}
test('Linux permanent credentials survive a fresh process and stay out of plaintext files',linux,t=>{
 const root=scratch(t)
 savePermanent(root,record())
 assert.deepEqual(loadPermanent(root,account,'ws'),record())
 for(const name of fs.readdirSync(root)){
  assert.equal(fs.statSync(join(root,name)).mode&0o777,0o600)
  assert.ok(!fs.readFileSync(join(root,name)).includes(Buffer.from(key)))
  assert.ok(!fs.readFileSync(join(root,name)).includes(Buffer.from(actor)))
 }
 const res=spawnSync(process.execPath,[join(import.meta.dirname,'credential_store.mjs')],{
  input:JSON.stringify({root,account,provider:'ws'}),encoding:'utf8'})
 assert.equal(res.status,0)
 assert.equal(res.stderr,'')
 assert.deepEqual(JSON.parse(res.stdout),record())
 const original=fs.readFileSync(join(root,account+'.vault'))
 assert.throws(()=>savePermanent(root,record()),/EEXIST/)
 assert.deepEqual(fs.readFileSync(join(root,account+'.vault')),original)
})
test('Linux permanent storage rejects tampering, account copying, provider mismatch and unsafe permissions',linux,t=>{
 const root=scratch(t)
 savePermanent(root,record())
 const path=join(root,account+'.vault'),original=fs.readFileSync(path)
 fs.copyFileSync(path,join(root,other+'.vault'))
 assert.throws(()=>loadPermanent(root,other,'ws'))
 assert.throws(()=>loadPermanent(root,account,'free'))
 const doc=JSON.parse(original);doc.data=(doc.data[0]==='A'?'B':'A')+doc.data.slice(1)
 fs.writeFileSync(path,JSON.stringify(doc))
 assert.throws(()=>loadPermanent(root,account,'ws'))
 fs.writeFileSync(path,original);fs.chmodSync(path,0o644)
 assert.throws(()=>loadPermanent(root,account,'ws'))
 fs.chmodSync(path,0o600);fs.chmodSync(root,0o755)
 assert.throws(()=>loadPermanent(root,account,'ws'))
})
test('Linux permanent storage refuses symlinks, hardlinks and malformed requests',linux,t=>{
 const root=scratch(t),outside=scratch(t)
 savePermanent(root,record())
 fs.symlinkSync(join(root,account+'.vault'),join(root,other+'.vault'))
 assert.throws(()=>loadPermanent(root,other,'ws'))
 assert.throws(()=>removePermanent(root,other))
 fs.unlinkSync(join(root,other+'.vault'))
 fs.linkSync(join(root,account+'.vault'),join(outside,'copy'))
 assert.throws(()=>loadPermanent(root,account,'ws'))
 fs.unlinkSync(join(outside,'copy'))
 const link=join(outside,'link');fs.symlinkSync(root,link)
 assert.throws(()=>loadPermanent(link,account,'ws'))
 assert.throws(()=>savePermanent(root,{...record(),account:'../bad'}))
 for(const request of [{}, {root,account,provider:'ws',extra:true}]){
  const r=spawnSync(process.execPath,[join(import.meta.dirname,'credential_store.mjs')],{input:JSON.stringify(request),encoding:'utf8'})
  assert.notEqual(r.status,0);assert.equal(r.stdout+r.stderr,'')
 }
})
test('permanent imports register retention metadata and deletion removes only the selected credential',linux,t=>{
 const root=scratch(t)
 const script='BASE_URL="https://free.pirten.com/v1"\nAPI_KEY="'+key+'"'
 const result=importTestProfile({script,name:'持久测试',limit:32,rev:0,storage:'permanent'},root,()=>{throw Error('keyring must not be used')})
 assert.equal(result.temporary,false);assert.equal(result.expiresAt,0)
 const a=profiles(root).accounts.find(a=>a.id===result.id)
 assert.equal(a.storage,'permanent')
 assert.equal(loadPermanent(root,result.id,'free').key,key)
 const rev=profiles(root).rev
 assert.equal(switchAccount({id:result.id,rev},root).account,result.id)
 const deleted=removeAccount({id:result.id,rev:rev+1,confirm:true},root,()=>true,
   a=>eraseCodexCredential(root,a,()=>assert.fail('direct import has no kernel key')))
 assert.equal(deleted.deleted,true);assert.equal(deleted.account,'original')
 assert.ok(!fs.existsSync(join(root,result.id+'.vault')))
 assert.ok(fs.existsSync(join(root,'vault.key')))
 assert.ok(!profiles(root).accounts.some(a=>a.id===result.id))
})
test('failed registration rolls back permanent ciphertext',linux,t=>{
 const root=scratch(t)
 fs.writeFileSync(join(root,'limits.lock'),'')
 const script='BASE_URL="https://free.pirten.com/v1"\nAPI_KEY="'+key+'"'
 assert.throws(()=>importTestProfile({script,name:'失败',limit:1,rev:0,storage:'permanent'},root),/not saved/)
 assert.ok(!fs.readdirSync(root).some(n=>n.endsWith('.vault')))
})
test('temporary credential deletion invalidates existing keys and accepts already expired keys',linux,t=>{
 const root=scratch(t),calls=[]
 eraseCodexCredential(root,{id:account,storage:'temporary'},args=>{calls.push(args);return '123'})
 assert.deepEqual(calls,[['search','@u','user','pirten-codex:'+account],['invalidate','123']])
 assert.doesNotThrow(()=>eraseCodexCredential(root,{id:account},()=>{throw Object.assign(Error('not found'),{missing:true})}))
 assert.throws(()=>eraseCodexCredential(root,{id:account},()=>{throw Error('keyring unavailable')}),/keyring unavailable/)
 assert.throws(()=>eraseCodexCredential(root,{id:account},args=>{if(args[0]==='invalidate')throw Error('keyring unavailable');return '123'}),/keyring unavailable/)
})

test('promotion keeps account identity and deletion removes both permanent ciphertext and the former temporary key',linux,t=>{
 const root=scratch(t),calls=[]
 const run=(args,input)=>{
  calls.push(args)
  if(args[0]==='pipe')return key+'\n'+actor
  return '123'
 }
 const script='BASE_URL="https://api.pirten.com"\nAPI_KEY="'+key+'"\n"x-openai-actor-authorization" = "'+actor+'"'
 const result=importTestProfile({script,name:'转存测试',limit:4,rev:0,storage:'temporary'},root,args=>'123')
 const item=profiles(root).accounts.find(a=>a.id===result.id)
 const changed=persistAccount({id:item.id,rev:1,confirm:true},root,()=>true,a=>persistCredential(root,a,run))
 assert.equal(changed.persisted,true)
 const current=profiles(root).accounts.find(a=>a.id===item.id)
 assert.equal(current.storage,'permanent');assert.equal(current.expiresAt,0)
 assert.equal(loadPermanent(root,item.id,'ws').key,key)
 assert.throws(()=>eraseCodexCredential(root,current,()=>{throw Error('keyring unavailable')}),/keyring unavailable/)
 assert.ok(fs.existsSync(join(root,item.id+'.vault')))
 eraseCodexCredential(root,current,run)
 assert.ok(calls.some(x=>x[0]==='invalidate'))
 assert.ok(!fs.existsSync(join(root,item.id+'.vault')))
})
