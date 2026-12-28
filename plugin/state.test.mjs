import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {join} from 'node:path'
import {syncBuiltinESMExports} from 'node:module'
import {readJsonState,readZone,readZoneReference,readPlan,readStoredPlan,readOutcome,readFinal,
  validateZone,validateZoneReference,validatePlan,validateStoredPlan,validateOutcome,validateFinal} from './state.mjs'

const workspace='a'.repeat(64)
const session='b'.repeat(64)
const head='c'.repeat(40)
const badge='d'.repeat(64)
const slot='task1'

const zone=()=>({
  workspace,session,project:'zone-'+session.slice(0,28),head,id:badge,
  blank:false,maa:true,test:false,review:false,published:false,recycled:false,diverged:false,
  kit:'k'.repeat(64),urls:['https://example.invalid/repo'],
  extensions:[{id:'e'.repeat(64),slots:['task1']}],custom:{nested:[1,'x',true,null]}
})
const plan=()=>({
  account:'original',channel:'pirten',head,key:'p'+badge.slice(0,15),version:2,schemaVersion:1,
  w:{project:'demo',parallel:1,tasks:[
    {slot:'task1',estimated_turns:24,owned_files:['src/a.py','pkg/b-c.ts'],task:'实现并验证功能',acceptance:'运行离线测试验证'},
    {slot:'task_2',owned_files:['src/Rust/inference_trial/m0.rs'],task:'实现第二个功能模块',acceptance:'执行离线测试覆盖边界'}
  ]}
})
const outcome=()=>({
  status:'needs_review',schemaVersion:1,
  results:[{slot:'task1',exit:0,seconds:12.5},{slot:'task2',exit:null}],
  started:{prepared:2,executing:2},peaks:{prepared:2,executing:1},
  pause:{slot:'task2',reason:'audit_review',kind:'needs_review',at:1}
})
const final=()=>({
  schemaVersion:1,
  result:{slot:'task1',exit:0,seconds:12.5},
  metrics:{calls:24,phase:'finished',flags:['ok'],gitAudit:'verified',sealed:true,archived:true,released:false,notStarted:false,uncommitted:false}
})

function invalid(fn,label){
 assert.throws(fn,error=>{
  assert.equal(error.code,'STATE_INVALID',label)
  assert.match(error.message,/状态记录无效/,label)
  assert.ok(!/sk-|TOPSECRET|SECRET-VALUE/.test(error.message),label+' must not echo content')
  return true
 },label)
}

test('valid zone records pass without mutation and preserve plain extension fields',()=>{
 const record=zone(),snapshot=JSON.stringify(record)
 const frozen=JSON.parse(snapshot)
 const deepFreeze=value=>{if(value&&typeof value==='object'){for(const v of Object.values(value))deepFreeze(v);Object.freeze(value)}return value}
 validateZone(frozen)
 assert.deepEqual(frozen,JSON.parse(snapshot))
 const result=validateZone(record,{workspace,session,project:'zone-'+session.slice(0,28),head})
 assert.equal(result,record)
 assert.deepEqual(record,JSON.parse(snapshot))
 assert.deepEqual(validateZone({workspace,session,project:'zone-'+session.slice(0,28),head}).custom,undefined)
 // Legacy records that never opened a baseline may omit head only in legacy mode.
 const headless={workspace,session,project:'zone-'+session.slice(0,28),test:true,id:badge}
 assert.throws(()=>validateZone(headless),{code:'STATE_INVALID'})
 validateZone(headless,undefined,{legacyHeadless:true})
 assert.throws(()=>validateZone({...headless,blank:false},undefined,{legacyHeadless:true}),{code:'STATE_INVALID'})
 assert.throws(()=>validateZone({...headless,published:true},undefined,{legacyHeadless:true}),{code:'STATE_INVALID'})
 // Real recycle results are quarantine objects, while booleans remain accepted.
 validateZone({...zone(),recycled:true})
 validateZone({...zone(),recycled:{quarantined:true,receipt:'r-1'}})
 validateZone({...zone(),schemaVersion:1})
 // A small fixture may only carry ownership fields (used by checkWriters).
 validateZoneReference({workspace:'same',session:'a'.repeat(64),id:'b'.repeat(64)},{workspace:'same'})
 assert.throws(()=>validateZoneReference({workspace:'same',session:'a'.repeat(64)},{workspace:'other'}),{code:'STATE_INVALID'})
})

test('zone schema rejects bad hashes, ownership, types, pollution and expected mismatches',()=>{
 const variants={
  'null record':()=>null,
  'array record':()=>[],
  'string record':()=>'zone',
  'date record':()=>new Date(),
  'missing workspace':()=>{const r=zone();delete r.workspace;return r},
  'missing session':()=>{const r=zone();delete r.session;return r},
  'missing project':()=>{const r=zone();delete r.project;return r},
  'uppercase workspace':()=>({...zone(),workspace:'A'.repeat(64)}),
  'short workspace':()=>({...zone(),workspace:'a'.repeat(63)}),
  'long workspace':()=>({...zone(),workspace:'a'.repeat(65)}),
  'short session':()=>({...zone(),session:'b'.repeat(63)}),
  'uppercase session':()=>({...zone(),session:'B'.repeat(64)}),
  'missing head':()=>{const r=zone();delete r.head;return r},
  'short head':()=>({...zone(),head:'c'.repeat(39)}),
  'long head':()=>({...zone(),head:'c'.repeat(41)}),
  'uppercase head':()=>({...zone(),head:'C'.repeat(40)}),
  'wrong project binding':()=>({...zone(),project:'zone-'+'b'.repeat(27)+'x'}),
  'secret project value':()=>({...zone(),project:'SECRET-VALUE'}),
  'bad id':()=>({...zone(),id:'d'.repeat(63)}),
  'numeric id':()=>({...zone(),id:123}),
  'bad blank':()=>({...zone(),blank:'no'}),
  'null maa':()=>({...zone(),maa:null}),
  'numeric test':()=>({...zone(),test:1}),
  'string review':()=>({...zone(),review:'false'}),
  'numeric published':()=>({...zone(),published:1}),
  'numeric diverged':()=>({...zone(),diverged:1}),
  'string recycled':()=>({...zone(),recycled:'yes'}),
  'bad recycled object':()=>({...zone(),recycled:{quarantined:'yes'}}),
  'numeric sourceOnly':()=>({...zone(),sourceOnly:1}),
  'string urls':()=>({...zone(),urls:'https://example.invalid'}),
  'numeric urls entry':()=>({...zone(),urls:[1]}),
  'numeric kit':()=>({...zone(),kit:1}),
  'bad testSession':()=>({...zone(),testSession:'test:abc'}),
  'negative dispatchedTurn':()=>({...zone(),dispatchedTurn:-1}),
  'fractional dispatchedTurn':()=>({...zone(),dispatchedTurn:1.5}),
  'bad lastCheckTurn':()=>({...zone(),lastCheckTurn:'1'}),
  'bad count':()=>({...zone(),count:1.5}),
  'bad requestHash':()=>({...zone(),requestHash:'x'}),
  'bad previousJob':()=>({...zone(),previousJob:'base:abc'}),
  'bad originHead':()=>({...zone(),originHead:'c'.repeat(41)}),
  'numeric report':()=>({...zone(),report:1}),
  'bad schemaVersion':()=>({...zone(),schemaVersion:2}),
  'string schemaVersion':()=>({...zone(),schemaVersion:'1'}),
  'non-finite extension':()=>({...zone(),custom:{n:Infinity}}),
  'non-plain extension':()=>({...zone(),custom:{when:new Date()}}),
  'function extension':()=>({...zone(),custom:{fn:()=>1}}),
  'nested constructor key':()=>JSON.parse(JSON.stringify(zone()).replace('"custom"','"constructor":{"prototype":{"x":1}},"custom"')),
  'prototype key':()=>JSON.parse(JSON.stringify(zone()).slice(0,-1)+',"__proto__":{"polluted":true}}'),
  'nested prototype key':()=>JSON.parse(JSON.stringify(zone()).slice(0,-1)+',"custom":{"__proto__":{"polluted":true}}}'),
  'symbol key':()=>{const r=zone();r[Symbol('x')]=1;return r},
  'sparse array':()=>({...zone(),custom:{list:new Array(2)}}),
  'accessor property':()=>{const r=zone();Object.defineProperty(r,'custom',{enumerable:true,get(){return 1}});return r}
 }
 for(const [label,make] of Object.entries(variants))invalid(()=>validateZone(make()),label)
 const good=zone()
 for(const expected of [{workspace:'f'.repeat(64)},{session:'f'.repeat(64)},{project:'zone-other'},{head:'f'.repeat(40)},{id:'f'.repeat(64)}])
  invalid(()=>validateZone(good,expected),'expected '+Object.keys(expected)[0])
 invalid(()=>validateZoneReference({workspace:'same',session:'bad',id:'b'.repeat(64)}),'bad reference session')
 invalid(()=>validateZoneReference({workspace:'same',session:'a'.repeat(64),id:'bad'}),'bad reference id')
 invalid(()=>validateZoneReference({workspace:'same',session:'a'.repeat(64),project:'zone-wrong'}),'bad reference project')
 invalid(()=>validateZoneReference({workspace:'same',session:'a'.repeat(64),published:'yes'}),'bad reference boolean')
})

test('valid plans pass; malformed plans, tasks and paths are rejected',()=>{
 const record=plan(),snapshot=JSON.stringify(record)
 assert.equal(validatePlan(record),record)
 assert.equal(JSON.stringify(record),snapshot)
 const legacy=plan();delete legacy.schemaVersion
 validatePlan(legacy)
 const stored={w:plan().w,head,scope:{account:'original',provider:'free',channel:'pirten',native:true,mode:'implement',maxTasks:2},until:1}
 assert.equal(validateStoredPlan(stored),stored)
 const variants={
  'non-plain plan':()=>[],
  'missing account':()=>{const p=plan();delete p.account;return p},
  'empty account':()=>({...plan(),account:'  '}),
  'numeric account':()=>({...plan(),account:1}),
  'wrong channel':()=>({...plan(),channel:'codex'}),
  'missing channel':()=>{const p=plan();delete p.channel;return p},
  'missing plan head':()=>{const p=plan();delete p.head;return p},
  'uppercase plan head':()=>({...plan(),head:'C'.repeat(40)}),
  'short plan head':()=>({...plan(),head:'c'.repeat(39)}),
  'long plan head':()=>({...plan(),head:'c'.repeat(41)}),
  'missing key':()=>{const p=plan();delete p.key;return p},
  'empty key':()=>({...plan(),key:''}),
  'numeric key':()=>({...plan(),key:1}),
  'string version':()=>({...plan(),version:'2'}),
  'fractional version':()=>({...plan(),version:2.5}),
  'missing version':()=>{const p=plan();delete p.version;return p},
  'missing w':()=>{const p=plan();delete p.w;return p},
  'array w':()=>({...plan(),w:[]}),
  'missing tasks':()=>({...plan(),w:{project:'demo'}}),
  'empty tasks':()=>({...plan(),w:{project:'demo',tasks:[]}}),
  'non-array tasks':()=>({...plan(),w:{project:'demo',tasks:{}}}),
  'array task':()=>({...plan(),w:{project:'demo',tasks:[[]]}}),
  'uppercase slot':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],slot:'Task1'}]}}),
  'numeric slot':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],slot:'1task'}]}}),
  'long slot':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],slot:'a'.repeat(33)}]}}),
  'empty owned_files':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:[]}]}}),
  'string owned_files':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:'src/a.py'}]}}),
  'absolute owned_file':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:['/etc/passwd']}]}}),
  'traversal owned_file':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:['src/../secret']}]}}),
  'backslash owned_file':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:['src\\a.py']}]}}),
  'drive owned_file':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:['C:/a.py']}]}}),
  'dot owned_file':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:['.']}]}}),
  'empty segment owned_file':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:['src//a.py']}]}}),
  'numeric owned_file':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],owned_files:[1]}]}}),
  'missing task text':()=>{const t={...plan().w.tasks[0]};delete t.task;return {...plan(),w:{...plan().w,tasks:[t]}}},
  'empty task text':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],task:'  '}]}}),
  'numeric task text':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],task:1}]}}),
  'missing acceptance':()=>{const t={...plan().w.tasks[0]};delete t.acceptance;return {...plan(),w:{...plan().w,tasks:[t]}}},
  'empty acceptance':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],acceptance:''}]}}),
  'numeric acceptance':()=>({...plan(),w:{...plan().w,tasks:[{...plan().w.tasks[0],acceptance:1}]}}),
  'bad plan schemaVersion':()=>({...plan(),schemaVersion:2}),
  'plan prototype key':()=>JSON.parse(JSON.stringify(plan()).slice(0,-1)+',"__proto__":{"polluted":true}}')
 }
 for(const [label,make] of Object.entries(variants))invalid(()=>validatePlan(make()),label)
 invalid(()=>validateStoredPlan({...stored,scope:[]}),'stored plan array scope')
 invalid(()=>validateStoredPlan({...stored,head:'bad'}),'stored plan bad head')
 invalid(()=>validateStoredPlan({...stored,w:{project:'demo',tasks:[{slot:'task1'}]}}),'stored plan incomplete task')
})

test('outcomes reject wrong shapes while accepting settled, pending and failed records',()=>{
 const record=outcome(),snapshot=JSON.stringify(record)
 assert.equal(validateOutcome(record),record)
 assert.equal(JSON.stringify(record),snapshot)
 validateOutcome({status:'pending'})
 validateOutcome({status:'preflight_failed',error:{code:'X'}})
 validateOutcome({status:'finished',results:[{slot:'task1',exit:0}],started:{prepared:0,executing:0},peaks:{prepared:0,executing:0},pause:null})
 const variants={
  'non-plain outcome':()=>[],
  'missing status':()=>({results:[]}),
  'empty status':()=>({status:''}),
  'numeric status':()=>({status:1}),
  'control status':()=>({status:'bad\nstatus'}),
  'long status':()=>({status:'s'.repeat(65)}),
  'string results':()=>({...outcome(),results:{}}),
  'null result item':()=>({...outcome(),results:[null]}),
  'array result item':()=>({...outcome(),results:[[]]}),
  'missing result slot':()=>({...outcome(),results:[{exit:0}]}),
  'bad result slot':()=>({...outcome(),results:[{slot:'Task1',exit:0}]}),
  'string result exit':()=>({...outcome(),results:[{slot:'task1',exit:'0'}]}),
  'fractional result exit':()=>({...outcome(),results:[{slot:'task1',exit:0.5}]}),
  'string result seconds':()=>({...outcome(),results:[{slot:'task1',exit:0,seconds:'1'}]}),
  'array started':()=>({...outcome(),started:[]}),
  'null started':()=>({...outcome(),started:null}),
  'string started prepared':()=>({...outcome(),started:{prepared:'2',executing:1}}),
  'negative started executing':()=>({...outcome(),started:{prepared:1,executing:-1}}),
  'fractional peaks':()=>({...outcome(),peaks:{prepared:1.5}}),
  'string peaks executing':()=>({...outcome(),peaks:{executing:'1'}}),
  'string pause':()=>({...outcome(),pause:'audit'}),
  'numeric pause reason':()=>({...outcome(),pause:{reason:1}}),
  'bad pause slot':()=>({...outcome(),pause:{slot:'Bad'}}),
  'string error':()=>({...outcome(),error:'boom'}),
  'bad outcome schemaVersion':()=>({...outcome(),schemaVersion:2}),
  'outcome prototype key':()=>JSON.parse(JSON.stringify(outcome()).slice(0,-1)+',"__proto__":{"polluted":true}}')
 }
 for(const [label,make] of Object.entries(variants))invalid(()=>validateOutcome(make()),label)
})

test('finals require result and metrics shapes and an optional expected slot',()=>{
 const record=final(),snapshot=JSON.stringify(record)
 assert.equal(validateFinal(record,slot),record)
 assert.equal(JSON.stringify(record),snapshot)
 validateFinal({result:{slot:'task1',exit:null},metrics:{}})
 validateFinal({result:{slot:'task1',exit:125},metrics:{calls:0,phase:'prepare_failed',flags:[]}})
 const variants={
  'non-plain final':()=>[],
  'missing result':()=>({metrics:{}}),
  'array result':()=>({result:[],metrics:{}}),
  'missing result slot':()=>({result:{exit:0},metrics:{}}),
  'bad result slot':()=>({result:{slot:'Task1',exit:0},metrics:{}}),
  'missing exit':()=>({result:{slot:'task1'},metrics:{}}),
  'string exit':()=>({result:{slot:'task1',exit:'0'},metrics:{}}),
  'fractional exit':()=>({result:{slot:'task1',exit:0.5},metrics:{}}),
  'string seconds':()=>({result:{slot:'task1',exit:0,seconds:'12'},metrics:{}}),
  'missing metrics':()=>({result:{slot:'task1',exit:0}}),
  'array metrics':()=>({result:{slot:'task1',exit:0},metrics:[]}),
  'null metrics':()=>({result:{slot:'task1',exit:0},metrics:null}),
  'string calls':()=>({...final(),metrics:{...final().metrics,calls:'24'}}),
  'non-finite calls':()=>({...final(),metrics:{...final().metrics,calls:Infinity}}),
  'numeric phase':()=>({...final(),metrics:{...final().metrics,phase:1}}),
  'long phase':()=>({...final(),metrics:{...final().metrics,phase:'p'.repeat(65)}}),
  'string flags':()=>({...final(),metrics:{...final().metrics,flags:'ok'}}),
  'numeric flag':()=>({...final(),metrics:{...final().metrics,flags:[1]}}),
  'numeric gitAudit':()=>({...final(),metrics:{...final().metrics,gitAudit:1}}),
  'string sealed':()=>({...final(),metrics:{...final().metrics,sealed:'yes'}}),
  'numeric archived':()=>({...final(),metrics:{...final().metrics,archived:1}}),
  'string error':()=>({...final(),metrics:{...final().metrics,error:'boom'}}),
  'bad final schemaVersion':()=>({...final(),schemaVersion:2}),
  'final prototype key':()=>JSON.parse(JSON.stringify(final()).slice(0,-1)+',"__proto__":{"polluted":true}}')
 }
 for(const [label,make] of Object.entries(variants))invalid(()=>validateFinal(make()),label)
 invalid(()=>validateFinal(final(),'task2'),'expected slot mismatch')
})

test('safe readers map malformed, missing, non-regular and symlinked files to STATE_INVALID without echoing content',t=>{
 const dir=fs.mkdtempSync(join(os.tmpdir(),'pirten-state-read-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const good=join(dir,'good.json'),badJson=join(dir,'bad.json'),secret=join(dir,'secret.json'),proto=join(dir,'proto.json'),folder=join(dir,'folder'),missing=join(dir,'missing.json')
 fs.writeFileSync(good,JSON.stringify(zone()))
 fs.writeFileSync(badJson,'{"workspace":"'+'a'.repeat(64)+'","secret":"TOPSECRET')
 fs.writeFileSync(secret,'{"workspace":"SECRET-VALUE"}')
 fs.writeFileSync(proto,'{"workspace":"'+workspace+'","session":"'+session+'","project":"zone-'+session.slice(0,28)+'","head":"'+head+'","__proto__":{"polluted":true}}')
 fs.mkdirSync(folder)
 assert.deepEqual(readZone(good,{workspace,session}),zone())
 assert.deepEqual(readJsonState(good,'zone'),zone())
 assert.throws(()=>readJsonState(badJson,'zone'),error=>{
  assert.equal(error.code,'STATE_INVALID')
  assert.match(error.message,/zone/)
  assert.ok(!error.message.includes('TOPSECRET'))
  assert.ok(!error.message.includes(badJson))
  return true
 })
 assert.deepEqual(readJsonState(secret,'zone'),{workspace:'SECRET-VALUE'})
 invalid(()=>readZone(secret),'secret content')
 const bytesBefore=fs.readFileSync(badJson)
 invalid(()=>readZone(badJson),'bad json via readZone')
 assert.deepEqual(fs.readFileSync(badJson),bytesBefore)
 invalid(()=>readJsonState(missing,'zone'),'missing file')
 invalid(()=>readJsonState(folder,'zone'),'directory')
 invalid(()=>readJsonState(proto,'zone'),'prototype key file')
 invalid(()=>readJsonState(42,'zone'),'bad path type')
 // Wrong-owner record: valid JSON, rejected, bytes untouched.
 const wrong=join(dir,'wrong.json')
 const wrongBytes=Buffer.from(JSON.stringify({...zone(),workspace:'f'.repeat(64)}))
 fs.writeFileSync(wrong,wrongBytes)
 invalid(()=>readZone(wrong,{workspace,session}),'wrong owner')
 assert.deepEqual(fs.readFileSync(wrong),wrongBytes)
 // File helpers for plan/outcome/final.
 const planFile=join(dir,'plan.json'),outFile=join(dir,'outcome.json'),finalFile=join(dir,'task1.final')
 fs.writeFileSync(planFile,JSON.stringify(plan()))
 fs.writeFileSync(outFile,JSON.stringify(outcome()))
 fs.writeFileSync(finalFile,JSON.stringify(final()))
 assert.deepEqual(readPlan(planFile),plan())
 assert.deepEqual(readOutcome(outFile),outcome())
 assert.deepEqual(readFinal(finalFile,slot),final())
 fs.writeFileSync(planFile,'{"account":"original","channel":"codex"}')
 invalid(()=>readPlan(planFile),'invalid plan file')
 fs.writeFileSync(outFile,'{"status":7}')
 invalid(()=>readOutcome(outFile),'invalid outcome file')
 fs.writeFileSync(finalFile,'{"result":{"slot":"task2","exit":0},"metrics":{}}')
 invalid(()=>readFinal(finalFile,slot),'final slot mismatch')
 let linked=null
 try{linked=join(dir,'link.json');fs.symlinkSync(good,linked,'file')}catch{linked=null}
 if(linked)invalid(()=>readJsonState(linked,'zone'),'symlink')
})

test('readStoredPlan accepts the coordinator runner plan shape',t=>{
 const dir=fs.mkdtempSync(join(os.tmpdir(),'pirten-state-stored-'))
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
 const path=join(dir,'stored.json')
 const stored={w:plan().w,head,scope:{account:'original',provider:'free',channel:'pirten',native:true,mode:'implement',maxTasks:2},until:1}
 fs.writeFileSync(path,JSON.stringify(stored))
 assert.deepEqual(readStoredPlan(path),stored)
 fs.writeFileSync(path,'{"w":{"tasks":[]},"head":"'+head+'","scope":{}}')
 invalid(()=>readStoredPlan(path),'empty stored plan')
})

test('coordinator dispatch returns STATE_INVALID for corrupt or wrong-owner session records and leaves bytes untouched',async t=>{
 const home=fs.mkdtempSync(join(os.tmpdir(),'pirten-state-dispatch-'))
 const root=join(home,'.dsh','state','pirten'),dir=join(root,'native',workspace),file=join(dir,session+'.json')
 fs.mkdirSync(dir,{recursive:true})
 const original=os.homedir
 os.homedir=()=>home
 syncBuiltinESMExports()
 t.after(()=>{
  os.homedir=original
  syncBuiltinESMExports()
  fs.rmSync(home,{recursive:true,force:true})
 })
 const {dispatch,checkWriters}=await import('./coordinator.mjs')
 const ctx={workspace,session,turn:1,request:'检查',action:'status'}
 // Corrupt JSON: explicit error, no content echo, file untouched and no repair files created.
 const corrupt=Buffer.from('{"workspace":"'+workspace+'","secret":"TOPSECRET-123"')
 fs.writeFileSync(file,corrupt)
 const failed=await dispatch(ctx)
 assert.equal(failed.ok,false)
 assert.equal(failed.error.code,'STATE_INVALID')
 assert.equal(failed.error.stage,'status')
 assert.ok(!JSON.stringify(failed).includes('TOPSECRET'))
 assert.deepEqual(fs.readFileSync(file),corrupt)
 assert.deepEqual(fs.readdirSync(dir),['b'.repeat(64)+'.json'])
 // Valid JSON but wrong owner/workspace.
 const wrongRecord={...zone(),workspace:'f'.repeat(64),id:undefined}
 delete wrongRecord.id
 const wrongBytes=Buffer.from(JSON.stringify(wrongRecord))
 fs.writeFileSync(file,wrongBytes)
 const wrong=await dispatch(ctx)
 assert.equal(wrong.ok,false)
 assert.equal(wrong.error.code,'STATE_INVALID')
 assert.deepEqual(fs.readFileSync(file),wrongBytes)
 // A structurally valid record still works and is not rewritten by a read-only status call.
 const goodRecord={workspace,session,project:'zone-'+session.slice(0,28),head,blank:false,maa:true}
 const goodBytes=Buffer.from(JSON.stringify(goodRecord))
 fs.writeFileSync(file,goodBytes)
 const ok=await dispatch(ctx)
 assert.equal(ok.ok,true,JSON.stringify(ok.error))
 assert.equal(ok.status,'idle')
 assert.equal(ok.dispatched,false)
 assert.ok(!ok.published)
 assert.deepEqual(fs.readFileSync(file),goodBytes)
 // A corrupt sibling record blocks cross-session writer inspection explicitly.
 const checkDir=join(home,'check')
 fs.mkdirSync(checkDir)
 fs.writeFileSync(join(checkDir,'a'.repeat(64)+'.json'),'{"broken":')
 await assert.rejects(()=>checkWriters(checkDir,{workspace:'g'.repeat(64),session:'e'.repeat(64)},['src/a.rs'],()=>{throw Error('unused')},checkDir),{code:'STATE_INVALID'})
})
