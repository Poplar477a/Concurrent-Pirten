import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readFileSync,rmSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parseProfile,importProfile} from './accounts.mjs'
import {importTestProfile} from './codex-accounts.mjs'

const KEY='sk-test_Key.1234567890'
const ACTOR='actor_1+/= -XYZ'
const wsLines=({endpoint='https://api.pirten.com',key=KEY,actor=ACTOR}={})=>[
 `BASE_URL="${endpoint}"`,
 `API_KEY="${key}"`,
 `"x-openai-actor-authorization" = "${actor}"`,
].join('\n')
const freeLines=(key=KEY)=>[
 `export OPENAI_BASE_URL='https://free.pirten.com/v1/'`,
 `export OPENAI_API_KEY='${key}'`,
].join('\n')
const fails=(script,message)=>assert.throws(()=>parseProfile(script),error=>{
 assert.equal(error.message,message)
 return true
},'expected '+message)

const linux={skip:process.platform!=='linux'}
function scratch(t){
 const state=mkdtempSync(join(tmpdir(),'pirten-account-'))
 t.after(()=>rmSync(state,{recursive:true,force:true}))
 return state
}
test('Linux import stages in a private session, then publishes an expiring user key',linux,t=>{
 const state=scratch(t),calls=[]
 const input={script:freeLines(),name:'测试 1',limit:1,rev:0}
 const run=(args,stdin)=>{
   assert.equal(stdin,args[0]==='padd'?KEY:undefined)
   calls.push(args)
   return '123'
 }
 const result=importTestProfile(input,state,run)
 const label='pirten-codex:'+result.id
 assert.match(result.id,/^p[a-f0-9]{32}$/)
 assert.equal(result.temporary,true)
 assert.deepEqual(calls,[['padd','user',label,'@s'],['timeout','123','21600'],['setperm','123','0x003f0000'],
   ['link','123','@u'],['unlink','123','@s'],['search','@u','user',label]])
 const doc=JSON.parse(readFileSync(join(state,'limits.json')))
 assert.equal(doc.account,'original')
 assert.equal(doc.accounts.at(-1).id,result.id)
 assert.ok(!JSON.stringify([doc,calls,result]).includes(KEY))
 assert.throws(()=>importTestProfile(input,state,run),/stale revision/)
 assert.throws(()=>importTestProfile({...input,rev:1},state,run),/duplicate name/)
 assert.throws(()=>importTestProfile({...input,script:wsLines({actor:' '})},state,run),/invalid profile/)
 assert.equal(calls.length,6)
})
test('developer script with repeated shell and TOML fields keeps key and actor together',linux,t=>{
 const state=scratch(t)
 const header='http_headers = { "x-openai-actor-authorization" = "'+ACTOR+'" }'
 const script=["BASE_URL='https://api.pirten.com'", "API_KEY='"+KEY+"'", "ENABLE_WEBSOCKET='true'",
   "FRESH_CONFIG_HEAD='model_provider = \"pirten\"",'base_url = "https://api.pirten.com"',
   'experimental_bearer_token = "'+KEY+'"',header,"supports_websockets = true'",
   'FRESH_AUTH_JSON=\'{"OPENAI_API_KEY":"'+KEY+'"}\'',"settings = '"+header+"'"].join('\n')
 const calls=[]
 const result=importTestProfile({script,name:'测试1',limit:1,rev:0},state,(args,input)=>{
   calls.push(args)
   assert.equal(input,args[0]==='padd'?KEY+'\n'+ACTOR:undefined)
   return '234'
 })
 const doc=JSON.parse(readFileSync(join(state,'limits.json')))
 assert.equal(doc.accounts.at(-1).provider,'ws')
 for(const value of [KEY,ACTOR])assert.ok(!JSON.stringify([doc,calls,result]).includes(value))
})
test('failed Linux key setup and metadata conflicts invalidate the staged key',linux,t=>{
 for(const fault of ['timeout','setperm','link','unlink','search','locked']){
   const state=scratch(t),calls=[]
   if(fault==='locked')writeFileSync(join(state,'limits.lock'),'')
   const run=args=>{
     calls.push(args)
     if(args[0]===fault){
       if(fault==='search')return '999'
       throw Error('keyring unavailable')
     }
     return '123'
   }
   assert.throws(()=>importTestProfile({script:freeLines(),name:'test',limit:1,rev:0},state,run),/keyring unavailable|not saved/)
   assert.deepEqual(calls.at(-1),['invalidate','123'])
   assert.equal(existsSync(join(state,'limits.json')),false)
 }
})

test('parses a websocket profile with literal key and actor',()=>{
 assert.deepEqual(parseProfile(wsLines()),{provider:'ws',key:KEY,actor:ACTOR})
})

test('parses a free profile without actor and normalizes a trailing slash',()=>{
 assert.deepEqual(parseProfile(freeLines()),{provider:'free',key:KEY,actor:''})
})

test('handles BOM, CRLF, tabs, lowercase base_url and alternate key names',()=>{
 const script='\uFEFF'+[
  'export\tbase_url = "https://api.pirten.com/"',
  "  experimental_bearer_token='"+KEY+"'",
  '\t"X-OpenAI-Actor-Authorization" = "'+ACTOR+'"',
 ].join('\r\n')
 assert.deepEqual(parseProfile(script),{provider:'ws',key:KEY,actor:ACTOR})
})

test('accepts identical duplicate assignments and rejects conflicting ones',()=>{
 const duplicates=[wsLines(),'BASE_URL="https://api.pirten.com/"','API_KEY="'+KEY+'"','"x-openai-actor-authorization" = "'+ACTOR+'"'].join('\n')
 assert.deepEqual(parseProfile(duplicates),{provider:'ws',key:KEY,actor:ACTOR})
 fails(wsLines()+'\nAPI_KEY="another_key_123456"','invalid profile')
 fails(wsLines()+'\nBASE_URL="https://free.pirten.com/v1"','invalid profile')
 fails(wsLines()+'\n"x-openai-actor-authorization" = "other-actor"','invalid profile')
})

test('rejects unsupported or spoofed endpoints',()=>{
 for(const endpoint of [
  'https://api.pirten.com/v1',
  'http://api.pirten.com',
  'https://free.pirten.com',
  'https://free.pirten.com/v1/extra',
  'https://api.pirten.com.evil.example',
  'https://user:pass@api.pirten.com',
  'https://api.pirten.com?x=1',
  'https://api.pirten.com:443',
  'https://evil.example',
 ])fails(wsLines({endpoint}),'unsupported endpoint')
})

test('free endpoint must not declare an actor header',()=>{
 const script=freeLines()+'\n"x-openai-actor-authorization" = "'+ACTOR+'"'
 fails(script,'unexpected actor')
})

test('websocket profile requires exactly one non-empty bounded actor',()=>{
 fails(`BASE_URL="https://api.pirten.com"\nAPI_KEY="${KEY}"`,'invalid profile')
 fails(wsLines({actor:''}),'invalid profile')
 fails(wsLines({actor:'a'.repeat(4097)}),'invalid profile')
 fails(wsLines({actor:'bad<script>'}),'invalid profile')
 assert.deepEqual(parseProfile(wsLines({actor:'a'.repeat(4096)})),{provider:'ws',key:KEY,actor:'a'.repeat(4096)})
})

test('key syntax bounds: 12..512 accepted, short/long/bad characters rejected',()=>{
 fails(wsLines({key:'a'.repeat(11)}),'invalid profile')
 fails(wsLines({key:'a'.repeat(513)}),'invalid profile')
 fails(wsLines({key:'sk-test+plus+123'}),'invalid profile')
 fails(wsLines({key:'sk-test with space'}),'invalid profile')
 fails(wsLines({key:'$NOT_A_LITERAL'}),'invalid profile')
 assert.equal(parseProfile(wsLines({key:'a'.repeat(12)})).key,'a'.repeat(12))
 assert.equal(parseProfile(wsLines({key:'a'.repeat(512)})).key,'a'.repeat(512))
})

test('rejects nonliteral assignments for endpoints and keys',()=>{
 const prefix='BASE_URL="https://api.pirten.com"\n"x-openai-actor-authorization" = "'+ACTOR+'"\n'
 for(const line of [
  'API_KEY=plainvalue',
  'API_KEY = ${KEY}',
  'export OPENAI_API_KEY=$(cat secret)',
  'export OPENAI_API_KEY=$OPENAI_API_KEY',
  '   OPENAI_API_KEY =process.env.KEY',
 ])fails(prefix+line,'nonliteral assignment')
})

test('comments and unrelated assignments do not satisfy or trigger key parsing',()=>{
 const script=wsLines()+'\n# API_KEY=ignored\n// API_KEY=ignored\nMY_API_KEY="whatever"'
 assert.deepEqual(parseProfile(script),{provider:'ws',key:KEY,actor:ACTOR})
 fails('BASE_URL="https://api.pirten.com"\n"x-openai-actor-authorization" = "'+ACTOR+'"\n## API_KEY="'+KEY+'"','invalid profile')
})

test('rejects non-string, NUL and byte-oversized input as format errors',()=>{
 for(const value of [undefined,null,123,{},[],Buffer.from(wsLines())])fails(value,'format')
 fails(wsLines()+'\0','format')
 fails(wsLines().replace('https://api.pirten.com','https://api.pirten.com\0'),'format')
 const base=wsLines()
 const remaining=131072-Buffer.byteLength(base)
 const exact=base+'\n'+'x'.repeat(remaining-1)
 assert.equal(Buffer.byteLength(exact),131072)
 assert.deepEqual(parseProfile(exact),{provider:'ws',key:KEY,actor:ACTOR})
 fails(exact+'x','format')
})

test('size limit counts UTF-8 bytes rather than JS characters',()=>{
 const base=wsLines()
 const budget=131072-Buffer.byteLength(base)-1
 const n=Math.floor(budget/3)
 const near=base+'\n'+'中'.repeat(n)
 assert.ok(near.length<131072)
 assert.deepEqual(parseProfile(near),{provider:'ws',key:KEY,actor:ACTOR})
 fails(near+'中','format')
})

test('lone CR line endings are also treated as line separators by anchored patterns',()=>{
 assert.deepEqual(parseProfile(wsLines().split('\n').join('\r')),{provider:'ws',key:KEY,actor:ACTOR})
})

test('profile errors never echo secret material from the script',()=>{
 const marker='SuperSecretValue123456'
 for(const [script,expected] of [
  [wsLines({key:marker})+'\nAPI_KEY="'+marker+'X"','invalid profile'],
  [wsLines({endpoint:'https://evil.example',key:marker}),'unsupported endpoint'],
  [wsLines({key:marker,actor:'bad<script>'+marker}),'invalid profile'],
  [wsLines({key:marker})+'\nAPI_KEY='+marker,'nonliteral assignment'],
  [wsLines({key:marker})+'\0','format'],
 ]){
  assert.throws(()=>parseProfile(script),error=>{
   assert.equal(error.message,expected)
   assert.ok(!error.message.includes(marker))
   assert.ok(!error.message.includes('SuperSecret'))
   return true
  })
 }
})

test('importProfile rejects invalid names, limits and scripts before touching state',async()=>{
 const script=wsLines()
 const invalid=[
  {name:'',limit:2},
  {name:'   ',limit:2},
  {name:'a'.repeat(25),limit:2},
  {name:'bad/name',limit:2},
  {name:'bad-name',limit:2},
  {name:'a\nb',limit:2},
  {name:'a\u200bb',limit:2},
  {name:null,limit:2},
  {name:42,limit:2},
  {name:'ok',limit:3},
  {name:'ok',limit:0},
  {name:'ok',limit:64},
  {name:'ok',limit:'2'},
  {name:'ok',limit:null},
 ]
 for(const item of invalid){
  await assert.rejects(importProfile({script,...item,rev:0}),error=>{
   assert.equal(error.message,'invalid')
   return true
  })
 }
 await assert.rejects(importProfile({script,name:'SECRETNAME/../x',limit:2,rev:0}),error=>{
  assert.equal(error.message,'invalid')
  assert.ok(!error.message.includes('SECRETNAME'))
  return true
 })
 await assert.rejects(importProfile({script:'SECRET/../script',name:'bad name/../x',limit:2,rev:0}),/^Error: invalid$/)
})
