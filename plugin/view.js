import {errorView} from './error-view.mjs'

const $=id=>document.getElementById(id)
const fmt=x=>Number.isFinite(x)?x.toLocaleString('zh-CN'):'—'
const clock=t=>new Date(t).toLocaleTimeString('zh-CN',{hour12:false})
const date=t=>new Date(t).toLocaleString('zh-CN',{hour12:false})
const duration=s=>s==null?'—':Math.floor(s/60)+' 分 '+Math.floor(s%60)+' 秒'
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const flags={transport_hold:'集中断流保护',transport_store_failed:'断流记录写入失败',secret_found:'改动命中敏感信息扫描',auth_failed:'认证或权限异常',upstream_credential_rejected:'上游因检测到疑似凭据而拒绝请求',upstream_error:'上游响应异常',telemetry_unavailable:'用量记录异常',tool_result_pending:'工具结果未配对',rules_changed:'本槽规则缺失或内容改变',budget_stop:'上下文保护停止 · 保留现场',second_pass_incomplete:'追加复核未完成，保留现场',length_short:'低于 18 次，暂停扩容',length_unknown:'调用计数无法核实',length_handoff:'已到交接线',length_limit:'已到平台上限',stream_interrupted:'模型响应流中断',rate_limited:'服务端限流',startup_error:'启动失败，停止派发',interrupted:'批次已中止，未确认模型调用',not_started:'未派发',batch_frozen:'因批次冻结未派发',preparation_failed:'容器准备失败',execution_timeout:'等待退出文件超时',execution_error:'执行阶段异常',provider_denied:'服务端拒绝请求',archive_or_run_failed:'执行或归档异常',seal_failed:'容器封存失败',worker_rejected:'工作进程异常',git_invalid:'Git 归属校验失败',session_count:'会话数量异常',audit_review:'Git 审计需复核',exit_unknown:'无退出记录',nonzero_exit:'执行失败',usage_unknown:'暂无调用数据',below_18:'低于 18 次',handoff_required:'达到预算交接线',limit_reached:'达到上限',no_tools_seen:'未检测到工具调用',no_committed_diff:'无提交差异',dirty:'存在未提交改动',outside_ownership:'变更越界'}
const labels={blocked_403:'服务端拒绝 · 403',blocked_auth:'服务端拒绝',pending:'执行中或排队',finished:'执行已结束',needs_review:'待核对',preflight_failed:'预检失败'}
async function api(path){
 const r=await fetch(path,{headers:{'X-Pirten-View':'1'},signal:AbortSignal.timeout(50000)})
 if(!r.ok)throw Error()
 return await r.json()
}
function gauge(title,n,max,target,color,note){
 const high=n>=target&&target!==18||target===18&&n>=60
 return '<div><small>'+title+'</small><div class="split"><strong>'+fmt(n)+'</strong><small>/ '+fmt(max)+'</small></div><div class="track"><i class="'+(high?'alert':color)+'" style="width:'+Math.min(100,(n||0)/max*100)+'%"></i><em style="left:'+target/max*100+'%"></em></div><small>'+note+'</small></div>'
}
function repairLabel(run){
 if(!run)return ''
 if(run.phase==='done')return run.exit!==0?'修复退出异常':run.sessionPreserved===false?'原会话未保留':run.verified?'同会话修复已核验':'修复已结束 · 待核验'
 return ({reserved:'修复准备中',launched:'同会话修复中',failed:'修复启动失败',interrupted:'修复中断'})[run.phase]||'待核对'
}
function sessionStatus(r){
 const saved=r.sessionRecorded===true?'会话 ID 已登记':r.sessionRecorded===false?'会话 ID 未登记':'未记录会话状态'
 const expiry=r.expiresAt?(Date.now()<r.expiresAt?' · 封存至 '+new Date(r.expiresAt).toLocaleString():' · 封存期已过'):r.retentionUnknown?' · 封存期限待核实':''
 return saved+expiry
}
function audit(r){
 const mode=r.released?(r.releaseReason==='retention'?(r.workArchive?'对话已过期 · 工作副本已保存':'对话已过期 · Git 已归档'):'已释放 · Git 已归档'):r.notStarted?'未启动':r.interrupted?'已中止':r.legacy?'旧版共享容器':r.sealed?(r.archived?'已封存 · Git 已归档':'已停止 · 待复核'):r.phase==='prepared'?'已准备 · 待启动':r.queued?'待创建':r.gitVerified?'独立容器 · 联网':'待核实'
 const session=!r.legacy&&!r.notStarted?'<span>'+esc(sessionStatus(r))+'</span>':''
 const state=r.gitVerified?(r.uncommitted?'有未提交改动':'工作树干净'):'Git 未核实'
 const short=x=>x?esc(x.slice(0,10)):'—'
 return '<div class="audit"><span class="badge '+(r.legacy||r.uncommitted||r.gitAudit==='review'?'warn':r.gitVerified?'ok':'')+'">'+mode+'</span>'+session+
 (r.repair?'<span class="badge '+(r.repair.verified?'ok':'warn')+'">'+esc(repairLabel(r.repair))+(r.repair.phase==='launched'&&Number.isInteger(r.repair.callsObserved)?' · 已观察 '+fmt(r.repair.callsObserved)+' 次':'')+'</span>':'')+
 (r.emergency&&r.sealedCalls!==undefined?'<span>原封存 '+fmt(r.sealedCalls)+' 次 → 核验后 '+fmt(r.calls)+' 次 · 修复提交 <code>'+short(r.emergency.commitAfter)+'</code> · Git 审计与交接仍按原封存记录展示</span>':'')+
 '<span>'+state+'</span><span>容器 <code>'+esc(r.container||'—')+'</code></span><span>目录 <code>'+esc(r.dir||'—')+'</code></span>'+
 '<span>分支 <code>'+esc(r.branch||r.expected||'—')+'</code></span><span>基线 → 当前 <code>'+short(r.base)+' → '+short(r.commit)+'</code></span>'+
 '<span>提交 '+fmt(r.commitCount)+' 次</span><span>会话 '+fmt(r.sessions)+' 个</span></div>'
}
let lastCatalog=0
let workspaceRequest=0
async function workspaceList(){
 const request=++workspaceRequest
 lastCatalog=Date.now()
 try{
   const {projects,measured}=await api('/workspaces')
   if(request!==workspaceRequest)return
   if(current.codexAccounts){
     $('vault').textContent='仓库上限取自当前 Docker 配置 · '+clock(measured)
     $('catalog').replaceChildren(...projects.map(p=>{
       const row=document.createElement('div'),button=document.createElement('button')
       row.className='repo'
       for(const text of [p.project+' · '+p.count+' 批','基线 '+p.revision,'仓库上限 '+fmt(p.repoLimit)]){
         const cell=document.createElement('span');cell.textContent=text;row.append(cell)
       }
       button.textContent='查看最近批次'
       button.onclick=()=>{$('picker').value=p.id;$('picker').dispatchEvent(new Event('change'));$('controls').scrollIntoView()}
       row.append(button);return row
     }))
     if(!projects.length)$('catalog').textContent='当前账号暂无仓库记录。'
     return
   }
   $('vault').textContent='断网基线 · 无宿主挂载 · '+clock(measured)
   $('catalog').innerHTML=projects.map(p=>'<div class="repo"><b>'+esc(p.project)+'</b><code>'+esc(p.branch||'—')+'</code><code>'+esc(p.head?.slice(0,12)||'—')+'</code><span class="badge '+(p.valid&&p.clean?'ok':'warn')+'">'+(!p.valid?'Git 异常':p.clean?'基线干净':'存在改动')+'</span></div>').join('')
 }catch{
   if(request!==workspaceRequest)return
   $('vault').textContent=current.codexAccounts?'读取仓库记录失败':'基线不可用 · 暂停创建'
   $('catalog').textContent=current.codexAccounts?'请检查 CLI 本地记录':'请检查 pirten-vault-v2'
 }
}
function promptBlock(ref,label,summary='',kind='instruction'){
 return '<details class="task" data-kind="'+kind+'" data-ref="'+esc(ref)+'"><summary><b>'+esc(label)+'</b><span>'+esc(summary)+'</span></summary><div class="tools"><small>展开读取…</small><button hidden>复制指令</button></div><pre></pre></details>'
}
document.addEventListener('toggle',async e=>{
 const el=e.target
 if(!el.matches?.('details.task')||!el.open||el.dataset.loaded)return
 el.dataset.loaded='1'
 const ref=el.dataset.ref,pre=el.querySelector('pre'),caption=el.querySelector('small'),copy=el.querySelector('button')
 try{
   const isNote=el.dataset.kind==='handoff'
   const result=await api((isNote?'/handoff/':ref.includes('/')?'/instruction/':'/past/')+ref)
   copy.textContent=isNote?'复制交接':'复制指令'
   caption.textContent=result.kind
   pre.textContent=result.text||'没有可读取的用户指令'
   copy.hidden=!result.text
   copy.onclick=async()=>{
     try{await navigator.clipboard.writeText(pre.textContent);copy.textContent='已复制'}catch{copy.textContent='请选中文本复制'}
     setTimeout(()=>copy.textContent=isNote?'复制交接':'复制指令',1800)
   }
 }catch{caption.textContent='暂时无法读取，折叠后重新展开可重试';delete el.dataset.loaded}
},true)
function renderGroups(b,rows){
 const panel=$('parallelGroups'),layout=b?.layout
 panel.hidden=!layout
 if(!layout)return
 $('parallelCount').textContent=layout.groups+' 组 · 每组最多 '+layout.size+' 项 · 共 '+rows.length+' 项'
 const cards=[]
 for(let index=0;index<layout.groups;index++){
   const group=rows.slice(index*layout.size,(index+1)*layout.size)
   const running=group.filter(r=>r.executorRunning&&!r.sealed).length
   const passed=group.filter(r=>r.gitAudit==='verified'&&r.archived&&r.completion?.state==='complete').length
   const failed=group.filter(r=>r.error||r.providerDenied||r.exit>0||r.gitAudit==='review').length
   const state=failed?'bad':passed===group.length?'ok':running?'busy':''
   const description=failed?failed+' 项需核对':running?running+' 项执行中':passed===group.length?'全组验收完成':group.every(r=>r.sealed)?'等待验收':'排队或准备中'
   cards.push('<article class="team '+state+'"><b>第 '+(index+1)+' 组</b><span>'+description+'</span><small>验收 '+passed+' / '+group.length+' · 调用 '+group.reduce((n,r)=>n+(r.calls||0),0)+'</small></article>')
 }
 $('parallelCards').innerHTML=cards.join('')
}
function retryLine(r){
 return '<div class="audit">'+esc(errorView(r))+'</div>'
}
function exportButton(batch,row){
 const blocked=row.state==='blocked'||row.short===true||(row.sealed&&!row.released&&
   (row.error||row.gitAudit==='review'||row.exit>0||Number.isInteger(row.calls)&&row.calls<18))
 if(!blocked)return ''
 return '<div class="tools"><button type="button" data-export-batch="'+esc(row.sourceBatch||batch.id)+'" data-export-slot="'+esc(row.slot)+'">导出受阻工作区</button><small>源码现场可能含敏感数据，仅在本机核对</small></div>'
}
function codexRow(b,r){
 const state=({queued:'排队中',running:'运行中',held:'暂缓',blocked:'受阻',unknown:'进程待核实',review:b.state==='applied'?'已暂存':'待审阅'})[r.state]
 const stage=({normal:'正常',warn:'限制扩读',finish:'收尾',handoff:'交接',commit:'仅限提交',stop:'保护停止',invalid:'用量异常',offline:'离线'})[r.stage]
 const alert=[r.earlyWarning?'输入增长预警':'',r.short?'短会话，暂停后续派发':'',r.calls!==null&&!r.usageHealthy?'计数待核实':'',
   r.pendingTools?'工具待返回 '+fmt(r.pendingTools):'',r.unmatchedTools?'未配对 '+fmt(r.unmatchedTools):''].filter(Boolean)
 const ref=b.id+'/'+r.slot
 const task=promptBlock(ref,'查看计划任务书','任务 '+r.item+' · 独占文件与验收条件')
 const note=r.handoffExists?promptBlock(ref,'查看交接正文','展开核对摘要，不生成回执','handoff'):''
 const available=r.usageHealthy?'距保护停止 '+fmt(Math.max(0,86-r.calls))+' 次 / '+fmt(Math.max(0,225000-r.peakInput))+' 输入':'保护余量待核实'
 const cls=r.state==='blocked'?'bad':r.error||r.providerFailure||alert.length||['held','unknown'].includes(r.state)?'warn':b.state==='applied'?'ok':''
 return '<div class="row"><div><strong>'+esc(r.slot)+'</strong><p><span class="badge '+cls+'">'+state+'</span></p><small>计划项 '+fmt(r.item)+'</small></div>'+
   gauge('API 调用',r.calls,100,18,'',r.calls===null?'暂无统计':r.calls>=18?'达到 18 次':'低于 18 次')+
   gauge('单次输入峰值',r.peakInput,250000,180000,'green','最近输入 '+fmt(r.lastInput))+
   '<div><small>预算阶段</small><p><strong>'+(stage||'—')+'</strong></p><small>'+available+'</small></div>'+
   '<div><small>补丁涉及文件</small><p><strong>'+fmt(r.changed)+'</strong></p><small>'+(r.patch?'已记录补丁摘要':'暂无补丁摘要')+'</small></div>'+
   '<div class="audit"><span>'+esc(sessionStatus(r))+'</span><span>交接正文 '+(r.handoffExists?'已登记':'未确认')+'</span><span>补丁审计 '+(r.state==='review'?'通过，仍需业务验收':'未确认通过')+'</span><span>工具待返回 '+fmt(r.pendingTools)+' · 未配对 '+fmt(r.unmatchedTools)+'</span></div>'+
   retryLine(r)+(alert.length?'<div class="issue">'+esc(alert.join(' · '))+'</div>':'')+task+note+exportButton(b,r)+'</div>'
}
function codexSummary(b,rows){
 $('rollup').hidden=!b
 $('project').textContent=b?'槽位详情 · '+b.project:'暂无批次'
 const state=({pending:'运行中',interrupted:'运行状态待核实',applied:'已暂存',review:'待审阅',blocked:'受阻'})[b?.state]||'空闲'
 $('state').textContent=state
 $('state').className='badge '+(b?.state==='applied'?'ok':b&&!b.active?'warn':'')
 $('meta').textContent=b?[b.id.slice(0,16),'基线 '+b.revision,b.model,b.effort,date(b.start)].filter(Boolean).join(' · '):''
 if(!b)return []
 const count=state=>rows.filter(r=>r.state===state).length
 $('rollup').querySelector('h2').textContent='派发时的并发限制'
 $('rollState').textContent='本批上限 '+b.parallel
 $('rollSummary').textContent=['计划请求 '+fmt(b.requestedParallel),'账号 '+fmt(b.accountLimit),'仓库 '+fmt(b.repoLimit),'本阶段独立任务 '+rows.length,'后续依赖 '+fmt(b.remaining)].join('　·　')
 $('rollTests').textContent='取四项中的最小值。旧批次缺失的数值显示为 —。'+(b.state==='interrupted'?'请在 CLI 核对 status 和 recover。':b.state==='applied'?'暂存不代表已提交。':'请在 CLI 核对交接、补丁和测试结果。')
 return [['运行中',fmt(b.running),'排队 '+b.queued+' · 暂缓 '+count('held')],['并发峰值',fmt(b.peakRunning),'按 CLI 运行状态统计'],
   ['补丁审计通过',count('review')+' / '+rows.length,'受阻 '+count('blocked')+' · 待核实 '+count('unknown')],
   ['已登记交接正文',rows.filter(r=>r.handoffExists).length+' / '+rows.length,'需逐份核对内容']]
}
function render(b,data){
 const pending=b?.state==='pending'
 const rows=data.rows, values=rows.filter(r=>Number.isInteger(r.calls))
 const totals=k=>values.length?fmt(values.reduce((a,r)=>a+(r[k]||0),0)):'—'
 const hits=values.filter(r=>r.calls>=18).length
 const peaks=values.map(r=>r.peakInput).filter(Number.isFinite)
 const c=data.classification,codex=current.codexAccounts
 const cards=[
 ...(codex?codexSummary(b,rows):[]),
 ...(c?[
 ['运行中',c.running,'其余未启动或待核实 '+c.other],
 ['响应流中断',c.stream,'解码 '+c.DECODE+' · 发送 '+c.SEND+' · 断开 '+c.DISCONNECTED],
 ['其他审计异常',c.review,'含非断流的服务错误'],
 ['Git 审计通过',c.verified,'另需核对交接与业务验收']]:[]),
 ['批次调用总数',totals('calls'),values.length+' / '+rows.length+' 个槽位有记录'],
 ['达到 18 次',values.length?hits+' / '+values.length:'—','按有记录的槽位统计'],
 codex?['短会话',rows.filter(r=>r.short).length,'按终态标记统计']:
 [rows.some(r=>r.emergency)?'原封存工具调用':'工具调用',totals('tools'),'收到 '+totals('toolResults')+' 次工具结果'],
 ['最高单次输入',peaks.length?fmt(Math.max(...peaks)):'—','上下文上限 250K tokens'],
 ...(codex?[]:[['执行并发峰值',fmt(data.peaks?.executing),'实际启动 '+fmt(data.started?.executing)+' / '+rows.length+' 个槽位'],
 ['容器准备峰值',fmt(data.peaks?.prepared),'进入执行的阶段单独统计']])]
 $('summary').innerHTML=codex&&!b?'':cards.map(([name,value,sub])=>'<article><span class="muted">'+name+'</span><b>'+value+'</b><small>'+sub+'</small></article>').join('')
 renderGroups(b,rows)
 if(!codex){
   const series=b?.progress
   $('project').textContent=b?.layout?'分组执行明细 · '+b.layout.slots+' 项':series?'第 '+series.batch+' 批 · 前批已合并 '+series.previous+' 项 · 本批 '+b.slots.length+' 项'+(series.fixed?' · 本批之后还有 '+series.remaining+' 项':''):b?.project||'暂无批次'
   $('state').textContent=labels[b?.state]||'空闲'
   $('state').className='badge '+(b?.state==='finished'?'ok':b&&!pending?'warn':'')
   $('meta').textContent=b?(b.revision?'起始版本 '+b.revision+'　·　':'')+date(b.start)+'　·　'+b.id.slice(0,10)+'　·　'+rows.length+' 个槽位　·　'+(b.account==='commandcode'?'CommandCode · DeepSeek V4.1 Flash · high':(current.accounts?.find(a=>a.id===b.account)?'Pirten · '+current.accounts.find(a=>a.id===b.account).name+' · high':'历史账号未记录')):''
 }
 const open=[...$('rows').querySelectorAll('details[open]')]
 const template=document.createElement('template')
 template.innerHTML=rows.map((r,index)=>{
   if(codex)return codexRow(b,r)
   const slotLabel=(b?.layout?'第 '+(Math.floor(index/b.layout.size)+1)+' 组 · ':'')+esc(r.slot)
   const task=promptBlock((r.sourceBatch||b.id)+'/'+r.slot,r.queued||r.notStarted?'计划指令 · 未下发':r.interrupted?'任务指令 · 已中止':'查看下发指令',r.summary)
   const alerts=(r.flags||[]).filter(f=>r.error?.stage!=='provider'||f!==r.error.code)
     .filter(f=>!pending||['handoff_required','limit_reached','outside_ownership'].includes(f))
   if(r.earlyWarning)alerts.push('输入增长过快，提前预警')
   if(r.usageHealthy===false)alerts.push('用量待核实')
   if(r.pendingTools||r.unmatchedTools)alerts.push('待返回 '+fmt(r.pendingTools)+' · 未配对 '+fmt(r.unmatchedTools))
   if(r.checkpointSaved)alerts.push('已记录预算检查点')
   if(r.governor && r.governor!=='normal')alerts.push(({warn:'限制扩读',finish:'收尾中',handoff:'交接保护',commit:'仅限提交',stop:'保护停机',invalid:'预算异常'})[r.governor]||'预算核验')
   else if(r.budget==='wrap')alerts.push('开始收尾')
   if(r.readError)alerts.push('读取异常')
   if(r.error?.code==='STREAM_INTERRUPTED')alerts.push(({DECODE:'响应体解码失败',SEND:'请求发送失败，受理未知',DISCONNECTED:'响应提前断开'})[r.streamFailure]||'响应未完成')
   if(r.gitAudit==='review'&&r.uncommitted)alerts.push('未提交改动待核对')
   if(r.gitAudit==='review'&&r.commitCount>0)alerts.push('已有提交待核对')
   const note=r.calls==null?'尚无统计':r.calls<18?(r.exit!=null?'短会话 · 未达 18 次':'目标 18 次，实际 '+r.calls+' 次'):r.calls>=68||r.peakInput>=180000?'已到交接线':r.lengthState==='unknown'?'计数待核实':'已达到 18 次'
    const label=r.phase==='frozen'?'因批次冻结未派发':r.phase==='prepare_failed'?'准备失败':r.notStarted?'未启动':r.interrupted?'已中止':r.exit!=null?'退出码 '+r.exit:r.executorRunning?'执行中':r.phase==='starting'?'正在启动':r.phase==='auditing'?'审计中':pending?(r.calls?'已产生调用':'等待数据'):'未返回退出码'
    if(r.notStarted)return '<div class="skipped"><b>'+slotLabel+'</b><span class="badge warn">'+label+'</span>'+retryLine(r)+task+(r.pauseReason?'<div class="issue">⚠ 冻结原因：'+esc(flags[r.pauseReason]||r.pauseReason)+'</div>':'')+'</div>'
   return '<div class="row"><div><strong>'+slotLabel+'</strong><p><span class="badge '+(r.exit?'bad':r.error||r.providerFailure||alerts.length?'warn':r.exit===0?'ok':'')+'">'+label+'</span></p><small>'+ (pending?'批次已用 '+duration((Date.now()-b.start)/1000):duration(r.seconds))+'</small></div>'+
     gauge('API 调用',r.calls,100,18,'',r.sealedCalls!==undefined?'封存 '+fmt(r.sealedCalls)+' → '+fmt(r.calls)+' · '+note:r.secondPass?'同会话复核 '+fmt(r.secondPass.before)+' → '+fmt(r.calls)+' · '+note:note)+gauge('单次输入峰值',r.peakInput,250000,180000,'green','180K 交接')+
     '<div><small>'+(r.emergency?'原封存':'')+'工具调用 / 返回</small><p><strong>'+fmt(r.tools)+' / '+fmt(r.toolResults)+'</strong></p><small>最近输入 '+fmt(r.lastInput)+'</small><br><small>'+(
        r.usageHealthy===true&&Number.isInteger(r.calls)&&Number.isInteger(r.peakInput)?
        '距保护停止 '+fmt(Math.max(0,86-r.calls))+' 次 / '+fmt(Math.max(0,225000-r.peakInput))+' 输入':'保护余量待核实')+
        '</small><br><small>'+(r.handoffExists?'交接文件存在':'交接文件待核验')+'</small></div>'+
     '<div><small>'+(r.emergency?'原封存':'')+'提交变更</small><p><strong>'+fmt(r.changed)+' 个文件</strong></p><small>未提交 '+fmt(r.dirtyCount)+' 个 · 越界 '+fmt(r.outside)+' 个'+(r.supplemented?' · 补充审计':'')+'</small></div>'+
     retryLine(r)+task+audit(r)+(r.rulesVerified?'<div class="issue">AGENTS.md 与 SKILL.md 校验一致'+(r.handoffReminded?' · 已提醒补写交接':'')+'</div>':'')+(r.completion?'<div class="issue">DSH 任务判断 · '+esc(({complete:'已完成',continue:'需要接续',blocked:'受阻',uncertain:'证据不足',pending:'等待 DSH 读交接',unknown:'缺少可用交接正文',notStarted:'未启动'})[r.completion.state]||'待核验')+' '+esc(r.completion.reason||'')+'</div>':'')+(alerts.length?'<div class="issue">⚠ '+alerts.map(f=>esc(flags[f]||f)).join(' · ')+'</div>':'')+exportButton(b,r)+'</div>'
 }).join('')||(codex?'当前账号还没有运行记录。使用 --account 启动 Docker 批次后，这里会自动显示进度。':'通过插件启动任务后，这里会自动显示调用状态。')
 for(const el of template.content.querySelectorAll('details')){
    const existing=open.find(o=>o.dataset.ref===el.dataset.ref&&o.querySelector('b').textContent===el.querySelector('b').textContent)
    if(existing)el.replaceWith(existing)
 }
 $('rows').replaceChildren(template.content)
}
let lastHistory=0,busy=false,again=false,lastReceipts,historyRequest=0
async function historyChart(){
 const ticket=++historyRequest
 try{
   const {recent,measured}=await api('/recent')
   if(ticket!==historyRequest)return
   const max=Math.max(50,...recent.map(r=>r.calls))
   $('hist').textContent=recent.length+' 份记录 · '+recent.filter(r=>r.calls>=18).length+' 份达到 18 次 · '+recent.filter(r=>r.calls<18).length+' 份低于 18 次'
   $('bars').innerHTML=recent.length?'<em style="bottom:'+18/max*100+'%"></em>'+recent.reverse().map((r,i)=>'<div class="col '+(r.calls<18?'low':'')+'" title="调用 '+fmt(r.calls)+' 次'+(r.tools==null?'':' · 工具 '+fmt(r.tools)+' 次')+' · 输入峰值 '+fmt(r.peakInput)+'" style="height:'+Math.max(1,r.calls/max*100)+'%"><b>'+fmt(r.calls)+'</b><small>'+(i+1)+'</small></div>').join(''):'暂无会话'
   $('bars').querySelectorAll('.col').forEach((bar,i)=>{
     const item=recent[i]
     bar.tabIndex=0;bar.setAttribute('role','button');bar.setAttribute('aria-label','第 '+(i+1)+' 条，查看指令')
     bar.onclick=()=>{
       $('past').innerHTML=item.ref?promptBlock(item.ref,'会话指令 · '+date(item.at),fmt(item.calls)+' 次调用'):'该记录无指令引用'
       const entry=$('past').querySelector('details')
       if(entry)entry.open=true
     }
     bar.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();bar.click()}}
   })
   $('sample').textContent='虚线标记 18 次　·　'+clock(measured)+' 采样'
   lastHistory=Date.now()
 }catch{if(ticket!==historyRequest)return;$('hist').textContent=current.codexAccounts?'历史数据暂不可用，请检查 CLI 本地记录':'历史数据暂不可用，请检查 Docker 和隔离区';$('bars').innerHTML='';$('sample').textContent=''}
}
function rollSummary(a,low=a.below18){
 return ['目标 '+a.target,'已启动 '+a.started+' / '+a.total,'归档 '+a.verified,'失败 '+a.failed,'低于 18 次 '+low,'限流 '+a.limited,'已释放 '+a.released].join('　·　')
}
async function refresh(force=false,snapshot=null){
 if(busy){if(force)again=true;return}
 busy=true
 $('refresh').disabled=true
 try{
   const payload=snapshot||await api('/batches')
   if(current&&payload.rev<current.rev)return
   updateControls(payload)
   const {batches,limit,occupied,preparations=[]}=payload
   const receipts=batches.filter(b=>b.repairVersion).map(b=>b.repairVersion).sort().join()
   const changed=receipts!==lastReceipts
   lastReceipts=receipts
   const repairKey=[payload.repairRevision,receipts,limit,occupied].join('|')
   if(!payload.codexAccounts&&(force||repairKey!==lastEmergencyKey||Date.now()-lastEmergency>15000))void loadEmergency(repairKey)
   const phase={queued:'等待',source:'取源',workspace:'验证工作区',toolchain:'构建工具',complete:'已完成'}
   const label={pending:'进行中',ready:'已就绪',failed:'已停止',unknown:'待核实'}
   $('preparing').hidden=!preparations.length
   $('sources').replaceChildren(...preparations.map(p=>{
     const row=document.createElement('p')
     const tools=p.tools?['CMake '+p.tools.cmake,'Ninja '+p.tools.ninja,'G++ '+p.tools.gpp].join(' / '):''
     row.textContent=[date(p.at),p.requestedBuild?'取源与配置工具':'取源',p.revision,phase[p.stage],label[p.status],tools,p.error].filter(Boolean).join('　·　')
     return row
   }))
   const matches=initialBatch?batches.filter(x=>x.id.startsWith(initialBatch)||payload.codexAccounts&&x.id.slice(4).startsWith(initialBatch)):[]
   const id=matches.length===1?matches[0].id:$('picker').value
   initialBatch=''
   const selected=batches.find(b=>b.id===id)
   let b=selected||batches[0]
   const options=[new Option('自动跟随最新批次',''),...batches.map(x=>new Option((x.layout?x.layout.groups+' 组并发 · ':x.progress?'第 '+x.progress.batch+' 批 · ':'')+x.project+' · '+(payload.codexAccounts?x.id.slice(4,12)+' · ':'')+date(x.start),x.id))]
   if(matches.length===1||$('picker').length!==options.length||options.some((o,i)=>o.value!==$('picker').options[i]?.value)){
     $('picker').replaceChildren(...options);$('picker').value=selected?.id||''
   }
   if(payload.codexAccounts){
     const key=batches.map(x=>x.id+':'+x.state).join('|')
     if(force||key!==lastCodexHistory||Date.now()-lastCatalog>10000)void workspaceList()
     if(force||key!==lastCodexHistory||Date.now()-lastHistory>48000){lastCodexHistory=key;lastHistory=Date.now();void historyChart()}
     if(!snapshot||force||lastBatch!==b?.id||lastData!==b?.updated||lastState!==b?.state){
       const data=b?await api('/batch/'+b.id):{rows:[]}
       if(payload.account!==current.account)return
       render(b,data);lastBatch=b?.id;lastData=b?.updated;lastState=b?.state
     }
     $('live').textContent=payload.incomplete?'●　部分记录不可用':batches.some(x=>x.active)?'●　有活动批次':'●　当前空闲'
     $('live').className='push'+(payload.incomplete?' off':'')
     $('stamp').textContent='当前账号 · '+batches.length+' 个本机批次　·　检查 '+clock(Date.now())
     $('error').textContent=payload.incomplete?'部分记录不可读或超出显示范围，统计可能不完整。':''
     return
   }
   if(remedyId!==b?.id){
     tracking=null
     remedyRows.clear()
     remedyId=b?.id
     recovery=null
     $('remedyRows').replaceChildren()
     $('remedyMessage').textContent=''
     $('resumeRemedy').hidden=true
   }
   $('remedy').hidden=!b||b.legacy||b.state==='pending'
   const group=payload.groups?.find(g=>g.ids.includes(b?.id))
   $('rollup').hidden=!group
   if(group){
     const a=group.report,t=a.tests
     $('rollState').textContent=!a.closed?'监看中':a.eligible?'已核验':a.eligible===false?'需复核':'正在汇总'
     $('rollState').className='badge '+(a.eligible?'ok':a.closed?'warn':'')
     $('rollSummary').textContent=rollSummary(a)
     $('rollTests').textContent=[group.ids.length+' 个批次',a.closed?'执行峰值 '+a.peak:'运行数按实时统计',a.collected?'合并 '+a.collected+' 项':'',t?'回归通过 '+t.passed+' / '+t.total+'，待办 '+t.todo:'',a.error||'',a.partial?'保留独立结果，未发布完整基线':'',a.published?'已更新隔离基线':''].filter(Boolean).join('　·　')
   }
   if(matches.length===1&&!$('remedy').hidden)$('inspectRemedy').click()
   else if(tracking)void trackTakeover(tracking)
   const catalog=force||Date.now()-lastCatalog>10000?workspaceList():null
   const hist=force||changed||Date.now()-lastHistory>48000?historyChart():null
   if(hist)lastHistory=Date.now()
   let data
   if(group&&!selected){
     const items=await Promise.all(group.ids.map(id=>api('/batch/'+id)))
     const rows=items.flatMap((part,i)=>part.rows.map(row=>({...row,sourceBatch:group.ids[i]})))
     const a=group.report
     data={rows,measured:Math.max(...items.map(i=>i.measured)),telemetry:items.find(i=>i.telemetry)?.telemetry,
       pause:items.find(i=>i.pause)?.pause,started:{executing:a.started},peaks:{executing:a.closed?a.peak:null}}
     b={...b,state:!a.closed?'pending':a.eligible===false?'needs_review':b.state}
   }else data=b?await api('/batch/'+b.id):{rows:[],measured:Date.now()}
   if(group&&!selected&&data.rows.some(r=>r.emergency)){
     const low=data.rows.filter(r=>Number.isInteger(r.calls)&&r.calls<18).length
     $('rollSummary').textContent=rollSummary(group.report,low)
   }
   if(!snapshot||changed||lastBatch!==b?.id||lastData!==data.measured){render(b,data);lastBatch=b?.id;lastData=data.measured}
   if(b?.id===remedyId){
     remedyRows=new Map(data.rows.filter(r=>!r.sourceBatch||r.sourceBatch===b.id).map(r=>[r.slot,r]))
     refreshRemedyUsage()
   }
   const offline=data.telemetry==='unavailable'
    if(!snapshot)$('activeCount').textContent=batches.filter(x=>x.active).length>1?'运行 —':'运行 '+data.rows.filter(r=>(r.executorRunning||r.running)&&!r.sealed).length
   $('live').textContent=offline?'●　采集异常':preparations.some(p=>p.status==='pending')?'●　正在准备工作区':payload.repairing?'●　修复中 '+payload.repairing+' 项':batches.some(x=>x.active&&x.state==='pending')?'●　有活动批次':'●　当前空闲'
   $('live').className='push'+(offline?' off':'')
   $('stamp').textContent='批次采样 '+clock(data.measured)+'　·　检查 '+clock(Date.now())
  $('error').textContent=offline?'隔离区统计暂不可用。当前仅显示本机派发记录。':data.pause?'批次冻结于 '+(data.pause.slot||'工作进程')+'：'+(flags[data.pause.reason]||data.pause.reason)+'；未启动槽位未重投。':''
   void Promise.all([hist,catalog])
 }catch{
   $('live').textContent='●　连接中断';$('live').className='push off'
   $('error').textContent='未能更新监控数据，已有数值可能过期。正在等待重新连接。'
 }finally{
   busy=false;$('refresh').disabled=false
   if(again){again=false;refresh(true)}
 }
}
let lastCodexHistory,lastState
let initialBatch=/^#(?:run-)?[0-9a-f]{6,64}$/.test(location.hash)?location.hash.slice(1):''
if(location.port==='18734'&&!document.querySelector('.codex-accounts')){
 document.querySelector('h1').textContent='封存任务补救'
 $('profiles').style.display='none'
 $('capacity').style.display='none'
 $('releaseTransport').style.display='none'
}
let remedyId,recovery,tracking,remedyRows=new Map()
function refreshRemedyUsage(){
 for(const el of $('remedyRows').querySelectorAll('[data-usage]')){
   const row=remedyRows.get(el.dataset.usage)
   el.textContent=row?.emergency?'封存 '+fmt(row.sealedCalls)+' → 修复后 '+fmt(row.calls)+' 次':el.dataset.original
 }
}
async function trackTakeover(info){
 if(!info||info.loading||info!==tracking||remedyId!==info.id)return
 info.loading=true
 try{
   const data=await api('/batch/'+info.next)
   if(info!==tracking||info.id!==remedyId)return
   const bySlot=new Map(data.rows.map(t=>[t.slot,t]))
   const totals=new Map()
   for(const [name,cell] of info.links){
     const t=bySlot.get(name)
     const state=t?.notStarted?'未启动':t?.gitAudit==='verified'?'Git 通过':t?.gitAudit==='review'?'待复核':
       t?.running||t?.executorRunning?'运行中':t?.queued?'排队中':'待核实'
     totals.set(state,(totals.get(state)||0)+1)
     const line=[' → '+name,state,t?.calls!=null?t.calls+' 次':'',t?.dirtyCount?t.dirtyCount+' 个未提交文件':'',t?errorView(t):''].filter(Boolean).join(' · ')
     if(cell.textContent!==line)cell.textContent=line
   }
   const title='已分配 '+info.links.length+' 项，'+[...totals].map(([state,n])=>state+' '+n).join('，')+'。禁止重复派发。'
   if(info.status.textContent!==title)info.status.textContent=title
 }catch{
   if(info===tracking)info.status.textContent='接手进度暂不可用，已有数据可能过期。禁止重复派发。'
 }finally{info.loading=false}
}
$('picker').onchange=()=>{
 recovery=null
 tracking=null
 remedyId=undefined
 $('resumeRemedy').hidden=true
 refresh(true)
}
$('inspectRemedy').onclick=async()=>{
 const id=remedyId
 if(!id)return
 tracking=null
 recovery=null
 $('resumeRemedy').hidden=true
 $('inspectRemedy').disabled=true
 $('remedyRows').replaceChildren()
 $('remedyMessage').textContent='核对原始任务和后续工作区…'
 try{
   const result=await api('/remedy/'+id)
   if(id!==remedyId)return
   if(!result.ok)throw Error()
   const next=result.successor
   const taken=result.items.filter(t=>t.takenBy)
   const count=taken.filter(t=>t.takeoverAudit==='verified').length
   $('remedyMessage').textContent=next?'已有接手批次 '+next+'，已匹配 '+taken.length+' 项，其中 '+count+' 项通过 Git 审计。禁止重复派发。':
     result.receipt?'允许接续的原任务为 '+result.itemsToResume.join('、')+'。请先核实没有重复操作和未处理的外部影响。':
     result.blocked==='ORIGINAL_SESSION_REQUIRED'?'原封存记录过短或用量未知。接续权限仍按原封存审计判断，修复后的调用数见下方。':'保留现场，暂不可接续。原因 '+result.blocked
   const links=[]
   for(const t of result.items){
     const row=document.createElement('p')
     const label={verified:'Git 通过',review:'待复核',pending:'尚无终态'}
     const usage=document.createElement('span')
     usage.dataset.usage=t.slot
     usage.dataset.original=t.notStarted?'未启动':(t.calls??'未知')+' 次'
     row.append(t.slot+'　',usage,'　原封存 '+(t.issue||label[t.gitAudit]||''))
     if(t.takenBy){
       const cell=document.createElement('span')
       cell.textContent=' → '+t.takenBy+' · '+(label[t.takeoverAudit]||'待核实')
       links.push([t.takenBy,cell])
       row.append(cell)
     }
     $('remedyRows').append(row)
   }
   refreshRemedyUsage()
   if(next&&links.length){
     const matches=current.batches.filter(b=>result.successorId?b.id===result.successorId:b.id.startsWith(next))
     if(matches.length===1){
       const link=document.createElement('a'),status=document.createElement('span')
       link.href='/#'+matches[0].id
       link.target='_blank'
       link.rel='noopener'
       link.textContent='查看接手批次 '+next
       status.textContent='正在核对接手进度…'
       $('remedyMessage').replaceChildren(link,'　',status)
       tracking={id,next:matches[0].id,links,status}
       void trackTakeover(tracking)
     }
   }
   if(result.receipt&&!current.operatorUntil){
     recovery={batch:id,receipt:result.receipt,validUntil:result.validUntil}
     $('resumeRemedy').hidden=false
   }
 }catch{if(id===remedyId)$('remedyMessage').textContent='无法核实原任务。保留现场，不启动新任务。'}
 finally{$('inspectRemedy').disabled=false}
}
$('resumeRemedy').onclick=async()=>{
 const proof=recovery
 if(!proof||proof.batch!==remedyId||!confirm('确定新开会话接手这些开发任务？旧会话轮数不变，可能影响旧记录结算及近期通过率。'))return
 recovery=null
 $('resumeRemedy').hidden=true
 try{
   const r=await accountPost('/remedy',{...proof,confirm:true})
   if(proof.batch===remedyId)$('remedyMessage').textContent=r.dispatched?'已启动 '+r.jobs+' 项接续任务。':'未派发，重新检查当前批次。'+(r.code||'')
 }catch{if(proof.batch===remedyId)$('remedyMessage').textContent='未确认启动结果，先刷新检查，禁止重复提交。'}
 refresh(true)
}
$('refresh').onclick=()=>refresh(true)
let lastEmergencyKey,lastEmergency=0,loadingEmergency=false,repeatEmergency
function updateEmergencyItems(items){
 const box=$('emergencyRows')
 const existing=new Map([...box.querySelectorAll('details')].map(el=>[el.dataset.key,el]))
 const wanted=new Set(items.map(item=>item.batchId+'|'+item.slot))
 for(const [key,el] of existing)if(!wanted.has(key))el.remove()
 if(!items.length){
   if(!box.querySelector('p')){
     const p=document.createElement('p');p.textContent='没有待核对的封存槽位。';box.append(p)
   }
   return
 }
 box.querySelector('p')?.remove()
 for(const [i,item] of items.entries()){
   const key=item.batchId+'|'+item.slot
   let details=existing.get(key)
   if(!details){
     details=document.createElement('details');details.className='task';details.dataset.key=key
     const line=document.createElement('div');line.className='tools'
     const input=document.createElement('input')
     input.placeholder='可选续问，留空使用默认同会话续问';input.maxLength=8000
     input.style.flex='1';input.style.minWidth='0'
     const check=document.createElement('button');check.type='button';check.textContent='核对现场'
     check.dataset.emergencyInspect=key
     const run=document.createElement('button');run.type='button';run.textContent='同会话紧急修复'
     run.dataset.emergencyRun=key
     line.append(input,check,run)
     details.append(document.createElement('summary'),line,document.createElement('small'))
   }
   const last=item.lastEmergency
   const active=['reserved','launched'].includes(last?.phase)
   const phase=last?repairLabel({...last,verified:item.verifiedRun===last.runId}):''
   const count=item.sealedCalls!==undefined?'封存 '+fmt(item.sealedCalls)+' → 核验后 '+fmt(item.calls)+' 次':(item.calls??'?')+' 次'
   details.querySelector('summary').textContent=[item.batch,item.slot,count,phase,(item.issues||[]).join('、')].filter(Boolean).join(' · ')
   details.querySelector('small').textContent='容器 '+item.container+' · 原封存退出 '+item.exit+' · Git 审计 '+(item.gitAudit||'—')+' · '+(item.archived?'已归档':'待复核')
   details.dataset.active=active?'1':'0'
   for(const button of details.querySelectorAll('button'))button.disabled=active||details.dataset.posting==='1'
   if(box.children[i]!==details)box.insertBefore(details,box.children[i]||null)
 }
}
async function loadEmergency(key=lastEmergencyKey){
 if(loadingEmergency){repeatEmergency={key};return}
 loadingEmergency=true
 try{
   const data=await api('/emergency-view')
   const items=data.items||[]
   updateEmergencyItems(items)
   const runs=$('emergencyRuns');runs.replaceChildren()
   const recent=data.runs||[]
   const active=recent.filter(r=>['reserved','launched'].includes(r.phase))
   $('emergencySummary').textContent='待核对 '+items.length+' 个封存槽位 · 修复中 '+active.length+' 个 · 并发占用 '+(data.occupied??'—')+' / '+(data.policy?.limit??'—')+'。对话保留 6 小时，原地修复结束后重新计时。'
   for(const r of [...active,...recent.filter(r=>!active.includes(r)).slice(0,8)]){
     const p=document.createElement('p');p.className='muted'
     const after=r.callsAfter??r.callsObserved
     p.textContent=['修复 '+String(r.runId||'').slice(0,8),r.slot,repairLabel(r),r.exit!=null?'exit '+r.exit:'',
       r.callsBefore!=null?'调用 '+r.callsBefore+(after!=null?' → '+after:''):'',
       r.sessionPreserved===false?'会话文件变化':'',r.outsideCount?'越界 '+r.outsideCount+' 个文件':'',
       r.governorNote,r.note||''].filter(Boolean).join(' · ')
     runs.append(p)
   }
   const id=$('emergencyMessage').dataset.watch
   const watched=id&&recent.find(r=>r.runId===id)
   if(watched){
     $('emergencyMessage').textContent=watched.slot+' · '+repairLabel(watched)
     if(!active.includes(watched))delete $('emergencyMessage').dataset.watch
   }
   lastEmergencyKey=key
   lastEmergency=Date.now()
 }catch{
   $('emergencySummary').textContent='修复状态更新失败，已有数据可能过期。'
   lastEmergency=0
 }finally{
   loadingEmergency=false
   if(repeatEmergency){const next=repeatEmergency;repeatEmergency=null;void loadEmergency(next.key)}
 }
}
$('inspectEmergency').onclick=()=>loadEmergency()
$('emergencyRows').addEventListener('click',async e=>{
 const btn=e.target.closest('button')
 if(!btn)return
 const key=btn.dataset.emergencyInspect||btn.dataset.emergencyRun
 if(!key)return
 const [batch,slot]=key.split('|')
 const details=btn.closest('details')
 if(details.dataset.active==='1'||details.dataset.posting==='1')return
 const input=details.querySelector('input')
 function posting(value){
   details.dataset.posting=value?'1':'0'
   for(const b of details.querySelectorAll('button'))b.disabled=value||details.dataset.active==='1'
 }
 delete $('emergencyMessage').dataset.watch
 if(btn.dataset.emergencyInspect){
   posting(true)
   $('emergencyMessage').textContent='核对 '+slot+' 的封存容器与会话现场…'
   try{
     const r=await accountPost('/emergency',{action:'inspect',batch,slot})
     $('emergencyMessage').textContent=r.eligible
       ?('会话身份已核验，实际调用 '+r.session?.calls+' 次，'+(r.git?.recordStale?'封存记录落后于容器，但改动均在独占清单内；':'')+'未提交文件 '+r.git?.dirtyFiles?.length+' 个')
       :('不可修复：'+(r.blocked||'未知')+(r.detail?' · '+r.detail:''))
     if(r.governorMatches===true||r.governorNote)$('emergencyMessage').textContent+=' · '+(r.governorNote||'预算脚本版本一致')
   }catch{$('emergencyMessage').textContent='现场核对失败，保留封存状态。'}
   finally{posting(false)}
   return
 }
 if(!confirm('确认在封存会话 '+batch.slice(0,12)+' · '+slot+' 内补发 codex exec resume？将沿用原账户并占用 1 个并发名额。'))return
 posting(true)
 $('emergencyMessage').textContent='正在准备同会话续跑…'
 try{
   const r=await accountPost('/emergency',{action:'run',batch,slot,prompt:input?.value||undefined})
   $('emergencyMessage').textContent=r.ok
     ?('已启动同会话修复：run '+r.runId+'（调用 '+r.callsBefore+' 次起，占用 '+r.occupied+' / '+r.policy?.limit+'）。面板运行期间每 5 秒自动收尾并停止容器；若面板被关闭可用命令行 status '+r.runId+' --wait 收尾。')
     :('未启动：'+(r.code||'')+' '+(r.message||''))
   if(r.ok){
     details.dataset.active='1'
     $('emergencyMessage').dataset.watch=r.runId
     await loadEmergency()
     void refresh(true)
   }
 }catch{$('emergencyMessage').textContent='未确认启动结果，先刷新清单再决定，禁止重复提交。'}
 finally{posting(false)}
})
let timer,stream,lastBatch,lastData,current,dirtyLimit=false,saving=false
let managing=false,chosen=null
function updateAccounts(x){
 if(!x.accounts)return
 if(x.codexAccounts&&!$('profiles').dataset.codex){
   $('profiles').dataset.codex='1'
   const windows=x.credentialStore==='dpapi'
   const edition=(windows?'Windows':'Linux')+' · Codex CLI-Web '+x.version
   document.title='Pirten · '+edition
   document.getElementById('edition').textContent=' /　'+edition
   document.querySelector('h1').textContent='调用监控'
   $('profiles').querySelector('strong').textContent='当前账号'
   $('profileForm').querySelector('small').textContent='选择 Pirten Free 或开发者计划 WebSocket 的官方 .sh 文件（最多 128 KB）。只提取配置，不执行脚本。'+(windows?'凭据使用 Windows 当前用户的 DPAPI 加密。':'临时凭据使用内核密钥环，重启可能失效。永久凭据使用本机用户私有密钥加密，跨重启保留。同一用户或管理员仍可解密。')+'临时导入最长 6 小时，永久导入保留至主动删除。'+'备注保留，仅用汉字、英文字母、数字或空格，请勿填写密钥。'
   $('saveAccount').textContent='导入账号'
   $('message').textContent=''
   $('workspaces').querySelector('h2').textContent='使用此账号的仓库'
   $('bindings').textContent='按仓库路径摘要区分，显示最近批次的基线'
   $('vault').textContent='正在读取本机配置…'
   document.querySelector('label[for="limit"]').textContent='账号并发上限'
   $('accountNote').textContent='仅显示当前账号通过 --account 派发的 Docker 批次。导入后请单独切换。'
   $('profileForm').hidden=x.accounts.length>1
   $('importToggle').setAttribute('aria-expanded',String(!$('profileForm').hidden))
   $('histHelp').textContent='按批次启动时间排列 · 点击查看任务书'
   document.querySelector('footer').textContent='终端入口　'+(windows?'.\\codex\\pirten.ps1':'./codex/pirten')+' panel　·　调用次数来自 CLI 记录，平台计费和判分以服务端为准。'
 }
 const active=x.accounts.find(a=>a.id===x.account)
 if(!active)return
 const locked=!!x.occupied||x.batches.some(b=>b.state==='pending')
 $('who').textContent=active.name+' · '+(active.provider==='ws'?'WebSocket':'HTTP')
 const signature=JSON.stringify(x.accounts)
 const storageLabel=a=>a.storage==='permanent'?'永久':a.storage==='temporary'?(a.expiresAt<=Date.now()?'临时已过期':'临时至 '+clock(a.expiresAt)):'旧版存储'
 if($('accounts').dataset.list!==signature){
   $('accounts').replaceChildren(...x.accounts.map(a=>new Option(a.name+' · '+a.limit+' 并发 · '+storageLabel(a),a.id)))
   $('accounts').dataset.list=signature
 }
 $('accounts').value=chosen||x.account
 $('accounts').disabled=managing||saving
 $('switchAccount').disabled=managing||saving||locked||!$('accounts').value||$('accounts').value===x.account
 $('switchAccount').title=locked?'运行中或有排队批次，暂不能切换':''
 $('saveAccount').disabled=managing||saving
 $('persistAccount').disabled=managing||saving||locked||!/^p[0-9a-f]{32}$/.test($('accounts').value)||x.accounts.find(a=>a.id===$('accounts').value)?.storage==='permanent'
 $('deleteAccount').disabled=managing||saving||locked||!/^p[0-9a-f]{32}$/.test($('accounts').value)
 if(!$('accountLimit').length)$('accountLimit').replaceChildren(...x.levels.map(n=>new Option(n,n)))
 if(locked&&chosen&&!managing)$('accountNote').textContent='请等待运行中和排队的批次结束，再切换账号。'
}
async function accountPost(url,payload){
 const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Pirten-View':'1'},body:JSON.stringify(payload)})
 if(!r.ok){
   const reply=await r.json().catch(()=>({}))
   throw Error(reply.code||'HTTP_'+r.status)
 }
 return r.json()
}
const importErrors=new Map([
 ['INVALID_FIELDS','备注限 1 到 24 个汉字、英文字母、数字或空格。请检查并发上限。'],
 ['UNSUPPORTED_ENDPOINT','仅支持 Pirten Free 或开发者计划 WebSocket 的官方地址。'],
 ['INVALID_SCRIPT','请使用包含地址和密钥的完整官方 .sh 文件。开发者计划还需要 actor 授权字段。'],
 ['DUPLICATE_NAME','备注已存在，请换一个备注。'],['STALE','页面信息已过期，请刷新重试。'],
 ['VAULT','本机加密存储不可用，请检查账号目录归属及 0700 权限。'],
 ['DPAPI','本机加密失败。请检查 Windows 用户、Python 和安装目录。'],
 ['PROFILE_LIMIT','测试账号数量已达上限。'],['KEYRING','Linux 密钥环写入失败。请检查服务权限和 keyutils。'],
 ['SAVE_FAILED','本机保存失败，请检查账号目录是否可写。'],['HTTP_403','请通过 http://127.0.0.1:18732/ 打开本机面板。'],
 ['HTTP_413','文件过大，请选择较小的官方 .sh 配置文件。']
])
$('accounts').onchange=()=>{
 chosen=$('accounts').value===current.account?null:$('accounts').value
 dirtyLimit=false
 $('message').textContent=''
 $('accountNote').textContent=chosen?'尚未切换。切换后可调整该账号的并发上限。':'已选中当前生效账号。'
 updateControls(current)
}
$('importToggle').onclick=()=>{
 const form=$('profileForm')
 form.hidden=!form.hidden
 $('importToggle').setAttribute('aria-expanded',String(!form.hidden))
 if(form.hidden)$('scriptFile').value=''
}
$('switchAccount').onclick=async()=>{
 if(!chosen||managing||!current)return
 const to=current.accounts.find(a=>a.id===chosen)
 if(!to||!confirm(current.codexAccounts?'切换至「'+to.name+'」？仅影响后续显式指定面板账号的任务。':'切换至「'+to.name+'」并恢复 '+to.limit+' 并发？旧账号的未启动计划将无法使用新账号执行。'))return
 managing=true; updateControls(current)
 try{
   await accountPost('/account-switch',{id:chosen,rev:current.rev})
   chosen=null;dirtyLimit=false
   $('accountNote').textContent='已切换至 '+to.name+'。没有自动派发任务。'
 }catch{$('accountNote').textContent='未切换。请检查是否有活动批次或其他页面已更新设置。'}
 finally{managing=false;updateControls(current);refresh(true)}
}
$('persistAccount').onclick=async()=>{
 if(!current||managing)return
 const target=current.accounts.find(a=>a.id===($('accounts').value||current.account))
 if(!target||!confirm('将「'+target.name+'」改为永久保存？凭据会在本机加密存储，直至主动删除。同一用户或管理员仍可访问。'))return
 managing=true;updateControls(current)
 try{
   await accountPost('/account-persist',{id:target.id,rev:current.rev,confirm:true})
   $('accountNote').textContent='已改为永久保存，账号选择与历史记录保持不变。'
 }catch{$('accountNote').textContent='永久保存未完成，请核对凭据是否已过期，以及是否仍有活动任务。'}
 finally{managing=false;updateControls(current);refresh(true)}
}
$('deleteAccount').onclick=async()=>{
 if(!current||managing)return
 const target=current.accounts.find(a=>a.id===($('accounts').value||current.account))
 if(!target||!/^p[0-9a-f]{32}$/.test(target.id)||!confirm('删除「'+target.name+'」及本机保存的凭据？历史批次和会话记录保留。删除生效账号后将回到未选择状态。'))return
 managing=true;updateControls(current)
 try{
   await accountPost('/account-delete',{id:target.id,rev:current.rev,confirm:true})
   chosen=null;dirtyLimit=false
   $('accountNote').textContent='账号及对应凭据已删除，历史记录保留。'
 }catch{$('accountNote').textContent='删除未完成，请检查活动任务和配置版本后刷新。'}
 finally{managing=false;updateControls(current);refresh(true)}
}
$('saveAccount').onclick=async()=>{
 const f=$('scriptFile').files[0],name=$('accountName').value.trim(),limit=Number($('accountLimit').value)
 const note=$('accountNote')
 if(!current||managing)return
 if(!f||!/[.]sh$/i.test(f.name)||f.size>131072||!f.size||!name){note.textContent='请选择不超过 128 KB 的 .sh 文件，并填写账号备注。';return}
 managing=true;updateControls(current);note.textContent='正在本机处理…'
 try{
  const result=await accountPost('/account-import',{name,limit,storage:$('accountStorage').value,rev:current.rev,script:await f.text()})
  chosen=result.id===current.account?null:result.id;dirtyLimit=false
  note.textContent=(result.temporary?'临时导入完成，最长保留 6 小时。':result.duplicate?'已找到相同账号，未重复保存。':'永久导入完成，凭据已在本机加密保存至主动删除。')+'当前账号未变，可从列表选择后切换。'
  $('profileForm').hidden=true;$('importToggle').setAttribute('aria-expanded','false');$('accountName').value=''
 }catch(error){note.textContent=current.codexAccounts?'导入失败。'+(importErrors.get(error.message)??'无法连接本机服务，请刷新重试。'):'导入失败。请核对脚本格式、备注是否重复、配置版本和本机加密状态。'}
 finally{$('scriptFile').value='';managing=false;updateControls(current);refresh(true)}
}
$('releaseTransport').onclick=async()=>{
 const guard=current?.transport
 if(!guard?.revision||!confirm('已核实服务和现有任务？解除后仅允许后续新派发，不会重投失败任务。'))return
 try{await accountPost('/transport-release',{revision:guard.revision,rev:current.rev})}
 catch{$('error').textContent='保护状态已更新或仍有在途任务，请核对当前状态。'}
 refresh(true)
}
let changingPause=false
$('togglePause').onclick=async()=>{
 if(!current||changingPause)return
 const {operatorUntil:until,rev,account}=current
 if(until&&!confirm('已核对平台待判记录，允许本账户再开新会话？解除暂停不会自动补发。'))return
 changingPause=true
 $('togglePause').disabled=true
 try{
   const r=await accountPost('/operator-pause',{account,rev,until,paused:!until})
   if(!r.ok)throw Error()
 }catch{alert('未能更改暂停状态，请重新检查。')}
 finally{changingPause=false;refresh(true)}
}
function updateControls(x){
 if(current&&x.rev<current.rev)return
 const switched=current&&current.account!==x.account
 if(switched){
   dirtyLimit=false;chosen=null
   $('message').textContent=''
   $('accountNote').textContent='已切换至 '+x.accounts.find(a=>a.id===x.account).name+'。没有自动派发任务。'
   if(x.codexAccounts){
     historyRequest++;workspaceRequest++;lastCodexHistory=null;lastBatch=null;lastData=null;lastState=null
     $('picker').value=''
     for(const id of ['summary','rows','bars','past','meta','hist','sample','project','state','catalog','vault'])$(id).replaceChildren()
     $('rollup').hidden=true
   }
 }else if(current&&x.rev!==current.rev&&!saving){
   $('message').textContent=dirtyLimit?'设置已在其他页面更新。已放弃旧选择，请重新核对上限。':''
   dirtyLimit=false
 }
 const unavailable=x.codexAccounts&&x.account==='original'
 const pending=chosen&&chosen!==x.account
 const until=x.operatorUntil
 $('manualTitle').textContent=until?'当前账户新派发已暂停':'新会话保护'
 $('manualMessage').textContent=until?'本机暂停到 '+date(until)+'。在途请求继续。请先核对 Pirten 待判会话和最近 20 条记录。':'可暂停当前账户 24 小时。保留在途请求和并发设置。'
 $('togglePause').textContent=until?'核对后解除暂停':'暂停新派发 24 小时'
 if(x.codexAccounts){
   $('manualPause').hidden=unavailable
   $('manualMessage').textContent=until?'已暂停此账号的新批次，直到 '+date(until)+'。解除后不会自动派发。':'只暂停此账号后续的 run 和 next，当前批次可继续。'
 }
 $('togglePause').disabled=changingPause||managing||unavailable||!!pending||!Number.isSafeInteger(until)
 if(until){recovery=null;$('resumeRemedy').hidden=true}
 if('bindings' in x){
   const b=x.bindings
   $('bindings').textContent=b?'自动绑定 '+b.bound+' / '+b.total+' 个工作区 · '+b.sessions+' 个已登记会话'+(b.failed?' · '+b.failed+' 个待重试':''):'等待 DSH 登记工作区'
 }
 if('transport' in x){
   const g=x.transport
   $('transport').hidden=!g?.paused&&!x.quotaPaused
   $('releaseTransport').disabled=!!x.occupied||!g?.revision
   $('transportMessage').textContent=g?.unavailable?'无法核实断流记录，保留现场，检查本机存储。':
     g?.paused?'本账户当前接口在 '+g.windowSeconds+' 秒窗口内记录 '+g.count+' 个独立槽断流。阈值 '+g.threshold+'。在途任务继续，空闲后可解除。':''
 }
 if(x.codexAccounts&&(!$('transport').hidden)){
   $('transportMessage').textContent=[x.quotaPaused?'CLI 已记录限流。':'',x.transport?.unavailable?'断流记录不可读。':x.transport?.paused?'CLI 已触发断流保护。':'','请在 CLI 核对状态后单独处理。手动解除账号暂停不会清除这些记录。'].join('')
 }
 current=x
 updateAccounts(x)
 if(!$('limit').options.length)$('limit').replaceChildren(...x.levels.map(n=>new Option(n,n)))
 for(const o of $('limit').options)o.disabled=x.account==='developer'&&Number(o.value)>x.developerLimit
 if(!dirtyLimit)$('limit').value=x.limit
 $('limitTarget').textContent='生效账号　'+x.accounts.find(a=>a.id===x.account).name
 $('limit').disabled=saving||managing||!!pending||unavailable
 $('apply').disabled=$('limit').disabled||!dirtyLimit||Number($('limit').value)===x.limit
 $('used').textContent=unavailable?'未选择账号':'占用 '+x.occupied+' / '+x.limit
 if('running' in x)$('activeCount').textContent='运行 '+fmt(x.running)+(x.repairing?' · 修复 '+x.repairing:'')
 $('waiting').textContent='等待 '+fmt(x.queued)
 if(pending)$('message').textContent='所选账号尚未生效。请先切换账号，再修改设置。'
 else if(unavailable)$('message').textContent='导入账号并切换后，可设置并发上限。'
 else if(!dirtyLimit&&!$('message').textContent)$('message').textContent=x.codexAccounts?'修改仅用于新批次。实际并发还受仓库上限、计划和任务依赖约束。':'上限对所有对话生效。降档不打断正在执行的任务。'
 if(!pending&&x.occupied>x.limit)$('message').textContent=x.codexAccounts?'新上限将在下一批生效，当前批次继续。':'正在降档，现有任务继续，名额降至上限以下后再启动新任务。'
}
$('limit').onchange=()=>{
 if(!current||$('limit').disabled)return
 dirtyLimit=Number($('limit').value)!==current.limit
 $('apply').disabled=!dirtyLimit
 $('message').textContent='当前上限 '+current.limit+'，选中 '+$('limit').value+'。更新不会增加已授权的任务数量。'
}
$('apply').onclick=async()=>{
 if(!current||!dirtyLimit||$('limit').disabled||$('apply').disabled)return
 const limit=Number($('limit').value),{rev,account}=current
 const higher=limit>current.confirmed
 if(higher&&!confirm('此前确认的账户额度为 '+current.confirmed+' 并发。请先核实平台已允许 '+limit+' 并发。确认已获此额度并更新？'))return
 saving=true;updateControls(current)
 try{
  const r=await fetch('/limit',{method:'POST',headers:{'Content-Type':'application/json','X-Pirten-View':'1'},body:JSON.stringify({account,limit,rev,confirmQuota:higher?limit:undefined})})
  if(!r.ok)throw Error()
  const next=await r.json()
  dirtyLimit=false
  if(account!==current.account||next.rev<current.rev)return
  updateControls({...current,...next})
  $('message').textContent=current.codexAccounts?'已保存账号上限 '+limit+'，仅用于后续显式指定此账号的批次。':current.occupied>limit?'上限已降低。等待运行中任务自然结束。':'已保存全局上限 '+limit+'，所有对话共享，不会自动创建任务。'
 }catch{$('message').textContent='设置未保存。其他页面可能已更新，请核对当前上限后重试。';dirtyLimit=false}
 finally{saving=false;updateControls(current);refresh(true)}
}
function schedule(){
 stream?.close()
 clearInterval(timer)
 if($('timer').value==='live'){
   $('pulse').textContent='正在连接'
   stream=new EventSource('/events')
   stream.onmessage=e=>{
     const frame=JSON.parse(e.data)
     $('pulse').textContent='● 实时 '+clock(frame.at)
     if(busy&&current&&current.account!==frame.account)again=true
     updateControls(frame)
     refresh(false,frame)
   }
   stream.onerror=()=>$('pulse').textContent='重新连接中'
   stream.addEventListener('unavailable',()=>$('pulse').textContent='采集异常')
   return
 }
 $('pulse').textContent=$('timer').value==='0'?'已暂停':'定时刷新'

 clearInterval(timer)
 const seconds=Number($('timer').value)
 if(seconds)timer=setInterval(()=>refresh(),seconds*1000)
}
const saved=localStorage.getItem('pirten-refresh')
if(['live','5','10','30','60','0'].includes(saved))$('timer').value=saved
$('timer').onchange=()=>{
 localStorage.setItem('pirten-refresh',$('timer').value)
 schedule()
 if($('timer').value!=='0')refresh()
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&$('timer').value!=='0')refresh()})
schedule()
refresh()
if(!document.querySelector('.codex-accounts'))loadEmergency()

document.addEventListener('click',async event=>{
 const button=event.target.closest?.('button[data-export-batch]')
 if(!button||button.disabled)return
 if(!window.confirm('导出源码现场用于本机核对？归档可能含项目敏感数据，默认排除账号凭据、原始对话及运行配置。'))return
 const before=button.textContent
 button.disabled=true
 button.textContent='正在导出…'
 try{
  const response=await fetch('/workspace-export',{method:'POST',headers:{'X-Pirten-View':'1','Content-Type':'application/json'},
   body:JSON.stringify({account:current.account,rev:current.rev,batch:button.dataset.exportBatch,slot:button.dataset.exportSlot,confirm:true}),
   signal:AbortSignal.timeout(120000)})
  if(!response.ok){
   let code='EXPORT_FAILED'
   try{code=(await response.json()).code||code}catch{}
   const message=({EXPORT_NOT_BLOCKED:'该槽位没有受阻标记',EXPORT_NOT_SEALED:'请先等待容器停止封存',
    EXPORT_CONTAINER_UNAVAILABLE:'原容器已不存在',EXPORT_SCOPE:'账号或批次已变化，请刷新',EXPORT_SIZE_LIMIT:'工作区超过导出大小或文件数量上限',
    EXPORT_BUSY:'已有工作区正在导出'})[code]||'导出失败，请检查容器与本机权限'
   throw Error(message)
  }
  const disposition=response.headers.get('Content-Disposition')||''
  const name=disposition.match(/filename="([A-Za-z0-9.-]+)"/)?.[1]||'Pirten-blocked-workspace.tar.gz'
  const url=URL.createObjectURL(await response.blob()),link=document.createElement('a')
  link.href=url;link.download=name;link.click()
  setTimeout(()=>URL.revokeObjectURL(url),60000)
  button.textContent='已导出，原工作区保留'
 }catch(error){button.textContent=error.message}
 finally{button.disabled=false;setTimeout(()=>button.textContent=before,8000)}
})
