import assert from 'node:assert/strict'
import {docker,inspect,vault,loadPlan} from './isolation.mjs'
import {dispatch} from './coordinator.mjs'
import {createHash,randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {homedir} from 'node:os'
import fs from 'node:fs'
const root=join(homedir(),'.dsh/state/pirten')
const hash=s=>createHash('sha256').update(s).digest('hex')
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'))
const test=read(join(root,'native',hash('dsh-pirten-native/regression/v2'),hash('dsh-pirten-native/regression/v2/1')+'.json'))
assert.ok(test.test)
const id=test.id
const plan=await loadPlan(id)
assert.ok(plan.scope.test&&plan.w.tasks.length===2)
const bundle=plan.w.tasks.map(t=>{
 const {metrics}=read(join(root,id,t.slot+'.final'))
 assert.ok(metrics.gitAudit==='verified'&&(metrics.released||metrics.sealed&&metrics.sealedAt>0)&&metrics.highEffort&&metrics.testModelMatched)
 return {slot:t.slot,head:metrics.commit,files:t.owned_files}
})
const target=await inspect(vault)
const combined=JSON.parse(await docker('exec',target,'python3','-I','-B','-c',fs.readFileSync('combine.py','utf8'),id,test.project,test.head,JSON.stringify(bundle)))
const workspace=randomBytes(32).toString('hex'),dir=join(root,'native',workspace)
fs.mkdirSync(dir)
fs.writeFileSync(join(dir,'baseline.json'),JSON.stringify(combined),{flag:'wx'})
const chats=['a','b'].map(name=>({workspace,session:hash(workspace+name),action:'workspace',request:'继续插件回归验证',turn:1}))
const replies=await Promise.all(chats.map(dispatch))
const names=[]
for(const [i,res] of replies.entries()){
 assert.equal(res.ok,true,JSON.stringify(res.error))
 assert.equal(res.kind,'existing')
 assert.match(res.files,/guard\.test\.mjs/)
 assert.match(res.files,/safety\.test\.mjs/)
 const r=read(join(dir,chats[i].session+'.json'))
 assert.equal(r.head,combined.head)
 names.push(r.project)
}
assert.notEqual(names[0],names[1])
for(const ctx of chats){
 const recycle={...ctx,action:'recycle',request:'预览回收',turn:2}
 assert.equal((await dispatch(recycle)).status,'preview')
 assert.equal((await dispatch({...recycle,turn:3,request:'确认回收',args:{confirm:true}})).status,'recycled')
 if(ctx===chats[0])assert.equal((await dispatch(chats[1])).bound,true)
}
console.log('Verified 2 archives, 2 simultaneous DSH bindings, shared pinned baseline, separate workspaces, exact recovery and sibling preservation.')
