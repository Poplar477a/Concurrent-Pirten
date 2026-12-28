import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {captureNote} from './handoff.mjs'
test('native result and coordinator round trip for a stopped unarchived job',async t=>{
 const home=fs.mkdtempSync(join(os.tmpdir(),'dsh-flow-'))
 const root=join(home,'.dsh','state','pirten')
 const id='b'.repeat(64),workspace='c'.repeat(64),session='d'.repeat(64),slot='task1'
 const folder=join(root,'native',workspace),dir=join(root,id)
 fs.mkdirSync(folder,{recursive:true})
 fs.mkdirSync(dir)
 const out=join(dir,slot+'.assessment.json'),files=[out]
 function write(file,obj){files.push(file);fs.writeFileSync(file,JSON.stringify(obj),{flag:'wx'})}
 const original=os.homedir
 t.after(()=>{
  os.homedir=original
  syncBuiltinESMExports()
  for(const file of files)if(fs.existsSync(file))fs.unlinkSync(file)
  for(const path of [dir,folder,join(root,'native'),root,join(home,'.dsh','state'),join(home,'.dsh'),home])fs.rmdirSync(path)
 })
 os.homedir=()=>home
 syncBuiltinESMExports()
 const {dispatch}=await import('./coordinator.mjs')
 const {seenHandoffs}=await import('./native.mjs')
 const project='zone-'+session.slice(0,28)
 write(join(folder,session+'.json'),{id,workspace,session,project,test:true})
 write(join(dir,'plan.json'),{version:2,w:{project,tasks:[{slot}]}})
 write(join(dir,'outcome.json'),{status:'needs_review'})
 const m={gitVerified:true,gitAudit:'review',sealed:true,commit:'e'.repeat(40),lengthState:'ready',noteText:'解析测试受阻，依赖缺失。'}
 m.note=captureNote(id,{slot,handoff:'修复解析'},m)
 write(join(dir,slot+'.final'),{metrics:m,result:{slot,exit:1}})
 const call=(action,args={},seenHandoffs=[])=>dispatch({workspace,session,request:'检查',turn:1,action,args,seenHandoffs})
 const args={assessments:[{item:1,decision:'blocked',reason:'解析测试缺少依赖，无法完成'}]}
 assert.equal((await call('result',args)).error.code,'READ_HANDOFF_FIRST')
 const status=await call('status')
 assert.equal(status.completion.pending,1)
 assert.ok(!JSON.stringify(status).includes('解析测试'))
 const page=await call('result')
 assert.equal(page.handoffs[0].body,'解析测试受阻，依赖缺失。')
 const seen=seenHandoffs({snapshotEvents:()=>[
  {type:'tool/call',data:{callId:'c1',name:'pirten_result'}},
  {type:'tool/result',data:{message:{toolCallId:'c1',content:[{text:JSON.stringify(page)}]}}}
 ]})
 const result=await call('result',args,seen)
 assert.equal(result.completion.blocked,1)
 assert.equal(result.handoffs.length,0)
 assert.equal((await call('status')).jobs[0].completion.reason,args.assessments[0].reason)
 assert.equal((await call('result',{items:[1]})).handoffs.length,1)
})
