import test from 'node:test'
import assert from 'node:assert/strict'
import {parallelIntent,validateExpansion,stagedPlugin,stagedBody,dispatchInquiry,cancelledAfter} from './parallel-intent.mjs'

const pilot='在codex exec里面帮我代发，并行开到16个，先进行初步尝试确认能正常通过'
test('only an explicit plugin-test prefix selects plugin mode',()=>{
 for(const prefix of ['插件测试，','请执行插件自身隔离并发回归。','  运行插件压测: ','插件测试\n']){
   assert.equal(stagedPlugin(prefix+pilot),true)
   assert.equal(stagedBody(prefix+pilot),pilot)
   assert.deepEqual(parallelIntent(stagedBody(prefix+pilot)),{type:'pilot',target:16})
 }
 for(const text of [null,42,pilot,'插件开发，'+pilot,'检查插件测试代码，'+pilot,'比如，插件测试，'+pilot,'“插件测试，'+pilot+'”']){
   assert.equal(stagedPlugin(text),false)
   assert.equal(stagedBody(text),text)
 }
})
test('an inquiry or malformed ramp cannot fall back to a default dispatch',()=>{
 for(const text of ['开发完成了吗？','执行结束了没','看看之前的派发进度','确认一下目前任务状态','检查试跑是否通过',
   '查看上批结果，跑完了吗','是不是已经加到32并发','插件测试，'+pilot+'？','运行插件测试可以吗？',
   '举例：执行插件自身32并发压测','“执行插件测试”','> 请运行插件回归','比如我说合格了','如果合格就加到32并发',
   '插件测试，并行开到16个','请执行插件测试，先试跑','合格了，继续','合格了？','请加到16并发或者32并发',
   '在codex exec里面帮我代发','加到32并发，先等等','插件测试，先试跑，之后再说'])
   assert.equal(dispatchInquiry(text),true,text)
})
test('ordinary technical review, explicit work and complete staged instructions stay actionable',()=>{
 for(const text of [pilot,'插件测试，'+pilot,'合格了','加到32并发','请运行插件测试','执行插件自身 32 并发压测',
   '确认','请开发进度条','检查 MAA 如何支持 NPU？','我希望检查一下 MAA 当前如何最小方式实现 NPU 支持？',
   'MAA 支持 NPU 吗？只读复核','复核当前实现的兼容性','请分析 MAA 支持 Intel NPU 的最小实现路径？',
   '请检查MAA当前如何支持NPU？不要修改业务代码','拉取MAA源码并配置构建工具，准备研究NPU支持路径'])
   assert.equal(dispatchInquiry(text),false,text)
})
test('a withdrawn or replaced grant remains revoked across brief approvals or expansion',()=>{
 for(const text of ['暂停一下','先别派发','停下','取消任务','先不做了','后续都不要再执行','我不同意','拒绝继续',
   '我放弃这个方向','原计划撤销','换项目','改成另一个项目','先转只读','只做分析','仅复核','不写业务代码',
   '不合格','没有通过','修改任务范围','更换账号','目标有变','改为只做四项','不要扩容，先看看进度'])
   assert.equal(cancelledAfter(['你好',text,'合格了','加到32并发']),true,text)
})
test('greetings and progress checks do not revoke or renew a previous grant',()=>{
 for(const text of ['你好','继续','早上好','进展如何？','完成了吗？','任务是否已暂停？','取消了吗','还没通过吗？',
   '看看原任务的状态','不要暂停','不换项目','只看进度','合格了','加到32并发','“取消”是什么意思？'])
   assert.equal(cancelledAfter([text]),false,text)
 assert.equal(cancelledAfter([]),false)
})
test('a pilot authorizes a trial only, even with a larger explicit target',()=>{
 for(const [request,target] of [[pilot,16],['请先试跑一下，开到４并发。',4],
   ['并发设为 8，先试运行一次，确认能正常运行',8],['用 Codex Exec 代发，32 路并行，先初步尝试！',32]])
   assert.deepEqual(parallelIntent(request),{type:'pilot',target})
})
test('an unqualified verdict and an explicit capacity increase are distinct',()=>{
 for(const s of ['合格了','确认通过。','本次测试已经通过了','试跑合格！'])
   assert.deepEqual(parallelIntent(s),{type:'approve'})
 for(const [request,target] of [['加到32并发',32],['请将并发数增加至８',8],['扩容到 16 路并行',16],['并发升到4',4]])
   assert.deepEqual(parallelIntent(request),{type:'expand',target})
})
test('negations, quotes, status, discussion, mixed requests and ambiguous counts do not dispatch',()=>{
 for(const s of [null,undefined,32,{},'', '先不加到32并发','请勿加到32并发','禁止派发，'+pilot,'“合格了”',
   '「加到32并发」','`加到32并发`','例如：'+pilot,'如果合格了就加到32并发','进度如何','加到32并发了吗？',
   '讨论一下加到32并发','上次说过合格了','还没合格了','合格了，但先停下','合格了，加到32并发',
   '加到32并发？','并发开到16个','加到32并发\n不要执行','加到32并发或16并发','加到64并发','加到2并发',
   '加到032并发','加到1 6并发','并发16，先试跑8个',pilot+'，完成后自动扩容','确认','可以','继续','通过了吗'])
   assert.equal(parallelIntent(s),null,String(s))
})

const task=(task,...owned_files)=>({task,owned_files})
const old=[task('validate parser','src/parser.py')]
const add=[task('write unit tests','src/parser.test.py')]
test('capacity counts additions, disjoint siblings are accepted without mutating inputs',()=>{
 const snapshot=structuredClone([old,add])
 assert.equal(validateExpansion(old,add,1),true)
 assert.deepEqual([old,add],snapshot)
 const many=Array.from({length:32},(_,i)=>task('work '+i,'dir/'+i))
 assert.equal(validateExpansion(many.slice(0,16),many.slice(16),16),true)
 assert.throws(()=>validateExpansion(old,many,32),{code:'FANOUT'})
 for(const capacity of [0,NaN,undefined,-1,33,1.5,'1'])
   assert.throws(()=>validateExpansion(old,add,capacity),{code:'FANOUT'})
 assert.throws(()=>validateExpansion(old,many.slice(0,2),1),{code:'FANOUT'})
})
test('collision checks span both plans in both directions, and include a single task',()=>{
 for(const path of ['src/parser.py','src/Parser.PY','SRC','src/parser.py/more','Src/other.py']){
   const other=[task('new',path)]
   for(const [a,b] of [[old,other],[other,old],[[...old,...other],add],[[],[...old,...other]]])
     assert.throws(()=>validateExpansion(a,b,2),{code:'FILE_OVERLAP'})
 }
 assert.throws(()=>validateExpansion(old,[task('new','x','X')],1),{code:'FILE_OVERLAP'})
 for(const name of ['validate parser','ＶＡＬＩＤＡＴＥ  Parser','validate\nparser'])
   assert.throws(()=>validateExpansion(old,[task(name,'tests.py')],1),{code:'TASK_DUPLICATE'})
})
test('malformed plans and non-file scopes are rejected',()=>{
 for(const bad of [null,{},[],[null],[task('  ','file')],[task('missing')],[{task:'bad',owned_files:'path'}]])
   assert.throws(()=>validateExpansion(old,bad,1),{code:'INVALID_TASK'})
 for(const p of [null,'','../src','src//file','src/./a','src/../a','/src/file','C:/src/a','src\\file','src/*','src/file.','AGENTS.md'])
   assert.throws(()=>validateExpansion(old,[task('new',p)],1),{code:'INVALID_TASK'})
 assert.throws(()=>validateExpansion(null,add,1),{code:'INVALID_TASK'})
})
