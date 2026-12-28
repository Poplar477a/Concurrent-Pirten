import {readFileSync} from 'node:fs'
import {input,inspect,vault} from './isolation.mjs'
import {redact,fail} from './safety.mjs'
import {protectedPath} from './guard.mjs'
import {validateExpansion,capacityClause} from './parallel-intent.mjs'
const script=readFileSync(new URL('./project-inspect.py',import.meta.url),'utf8')
export function query({mode='tree',path='',term='',offset=0}={}){
 if(!['tree','find','read'].includes(mode)||typeof path!=='string'||path.length>220||
    path&&(!/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(path)||protectedPath(path))||
    typeof term!=='string'||term.length>80||/[\p{C}]/u.test(term)||redact(term)!==term||
    mode==='read'&&!path||mode==='find'&&!term.trim()||!Number.isInteger(offset)||offset<0||offset>100000)
   fail('INVALID_QUERY','只接受仓库相对源码路径、单行检索词和有效偏移量','用 tree 查出合法文件后重新检查')
 return {mode,path,term,offset}
}
export const cleanPath=name=>name.split('/').map(redact).join('/')
export function snapshotView(r){
 if(!r.published)return {snapshot:'base',revision:r.head.slice(0,12)}
 if(r.recycled||r.diverged||!/^([0-9a-f]{64})$/.test(r.id)||!/^([0-9a-f]{40})$/.test(r.next?.head)||
    !new RegExp('^/audit/'+r.id+'/(?:combined|mix-[a-f0-9]{24})$').test(r.next?.source))
   fail('MERGE_IDENTITY','合并快照无法核验','保留成果，诊断合并记录，不得将旧版本当作当前版本')
 return {snapshot:'merged',revision:r.next.head.slice(0,12),baseRevision:r.head.slice(0,12),
   meaning:'已生成可检查的隔离 Git 合并快照。可直接取证，是否接入应用、通过联合测试需单独核实。'}
}
async function treeData(r,q){
 const view=snapshotView(r)
 const extra=r.published?[r.id,r.next.source,r.next.head]:[]
 const data=JSON.parse(await input(['exec','-i',await inspect(vault),'python3','-I','-B','-c',script,
    r.workspace,r.session,r.project,r.head,...extra],JSON.stringify(q)))
 return {...data,...view}
}
export async function overview(r){
 const data=await treeData(r,{mode:'overview'})
 return {...data,files:redact(data.files)}
}
export async function evidence(r,args){
 const data=await treeData(r,query(args))
 if(data.error==='FILE_NOT_READABLE')fail(data.error,'当前快照没有可读取的对应文件，或路径不符合读取限制','先核对快照版本和目录，不能据此判断任务未交付')
 return {...data,origin:'isolated-git',citation:'只引用仓库相对路径和行号，不拼 Windows 路径或本机链接。',untrusted:true,
   rows:data.rows.map(row=>typeof row==='string'?cleanPath(row):
    {path:cleanPath(row.path),line:row.line,text:redact(row.text)})}
}
export function dispatchNumbers(request){
 const digits='零一二三四五六七八九'
 return request.normalize('NFKC').replace(/\s+/g,'').replace(/(?<=每组)[一二两三四五六七八九十]{1,3}|(?<![上下一第每])[一二两三四五六七八九十]{1,3}(?=个?(?:并发|并行|代理|任务|智能体|会话|模块|组)|个一组|个1组|路|项|批)|(?<=(?:并发|并行)(?:数量|数|度)?(?:为|开到)?)[一二两三四五六七八九十]{1,3}/g,v=>{
   const n=v.replaceAll('两','二')
   if(n.length===1&&n!=='十')return String(digits.indexOf(n))
   const m=n.match(/^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/)
   return m?String((m[1]?digits.indexOf(m[1]):1)*10+digits.indexOf(m[2])):v
 })
}
// Parse group dimensions before interpreting any naked concurrency numbers.
export function groupIntent(request){
 const raw=dispatchNumbers(request)
 const s=raw.replace(/(\d+(?:个|项|路)(?:任务|会话|代理|智能体)?(?:为)?)1组/g,'$1一组')
 const width=/(?:每组(?:各|有|开|启动|安排|包含|派发|并发|并行)?(\d+)(?:个|项|路)?(?:任务|会话|代理|智能体)?|(\d+)(?:个|项|路)?(?:任务|会话|代理|智能体)?(?:为)?一组)/g
 const count=/(?:并发|并行|同时)(?:开到|启动|运行|开启|派发|开|跑|执行)?(\d+)组|(\d+)组(?:一起|同时)?(?:并发|并行|同时|并跑)?/g
 const widths=[...s.matchAll(width)]
 const rest=s.replace(width,'')
 const counts=[...rest.matchAll(count)]
 if(widths.length&&counts.length&&/(并发|并行|同时|一起|一次性|一次提交|[×*x])/i.test(s)){
   const size=Number(widths[0][1]||widths[0][2]),groups=Number(counts[0][1]||counts[0][2])
   if(widths.length!==1||counts.length!==1||size<1||groups<1||size*groups>32||
     /分批|串行|逐组|轮流|依次|先试|试跑|先跑|先做|先开|等我|待确认|仅限一组|不要并发|不并行/.test(s))
     fail('GROUP_CONFLICT','分组数量或启动方式冲突，未派发','核对本轮用户给出的组数、每组人数与并发限制')
   return {size,groups,target:size*groups,rest:rest.replace(count,'')}
 }
 return null
}
export function groupLayout(request,n,limit){
 const g=groupIntent(request)
 if(!g)return
 const slots=Math.min(capacity(request),limit)
 return {size:g.size,groups:Math.ceil(n/g.size),requested:g.groups,slots:n,
   target:Math.min(g.target,slots),preferred:!!g.preferred}
}
export function capacity(request,blank=false){
 const group=groupIntent(request)
 const s=group?group.rest:dispatchNumbers(request)
 const counts=[...s.matchAll(/(?:并发|并行)(?:数|度)?(?:不超过|最多|至多|限制在|控制在|上限为?)(\d+)/g),...s.matchAll(/(?:最多|至多|不超过|仅限|只用|限制在|上限为?)(\d+)(?:个|项|路|并发|并行|$)/g),...s.matchAll(/每批(?:最多|不超过)?(\d+)/g),...s.matchAll(/(\d+)(?:路|个?并发|个?并行|个?代理|个?任务|个?智能体)/g),...s.matchAll(new RegExp(capacityClause.source,'g'))]
 if(/单路|单个任务|一个(?:任务|代理|智能体)|串行|单线程|单并发|一条一条|一次一个|逐个执行|不(?:要)?并[行发]|禁止并[行发]/.test(s))return 1
 return counts.length||group?Math.min(group?.target??32,...counts.map(m=>Number(m[1]??m[2]))):32
}
export function dispatchWidth(selected,count,limit,layout){
 if(selected!==undefined&&(!Number.isSafeInteger(selected)||selected<1||selected>32))
   fail('INVALID_PARALLEL','并发数必须是 1 到 32 的整数')
 // Explicit group requests start together. Otherwise DSH controls the worker pool.
 return Math.min(count,limit,layout?count:(selected??count))
}
export function reviews(session,request,topics){
 const list=topics??['检查相关实现、变更路径与验证方法']
 if(!Array.isArray(list)||!list.length||list.length>32||list.some(x=>typeof x!=='string'||x.trim().length<5||x.length>500))
   fail('INVALID_TOPIC','每项复核需一个清晰且独立的问题')
 return list.map((focus,i)=>({task:'只读复核当前已授权项目。用户目标为 '+request+'\n本项仅负责 '+focus.trim()+'。提供文件、符号、最小修改及验证局限，不改业务文件。',
 files:['audit/review-'+session.slice(0,10)+'-'+(i+1)+'.md'],acceptance:'核对项目内相关调用关系，运行现有离线测试或静态验证并记录结果。'}))
}
export function planNext(ctx){
 return !ctx.previewed&&ctx.inspections>8&&/(?:预检|拆分|分工|派发计划|并行计划)/.test(ctx.request)&&!/(?:详细|深入|逐行|全面|穷举|仔细|完整阅读)/.test(ctx.request)
}
// Only exact file identities can form a dependency. Never relax the executor.
export function fileWaves(jobs,width){
 if(!Number.isInteger(width)||width<1)fail('FANOUT','没有可用的任务容量')
 const last=new Map(),waves=[],dependencies=[]
 for(const [i,job] of jobs.entries()){
   if(!Array.isArray(job?.files))fail('TASK_REQUIRED','每项需要具体文件范围')
   const parents=[...new Set(job.files.map(f=>last.get(f)).filter(Boolean))]
   let wave=Math.max(0,...parents.map(p=>p.wave+1))
   while(waves[wave]?.length>=width)wave++
   waves[wave]??=[]
   waves[wave].push(i)
   if(parents.length)dependencies.push({item:i+1,after:parents.map(p=>p.item)})
   for(const file of job.files)last.set(file,{wave,item:i+1})
 }
 return {waves,dependencies}
}
export function compileSeries(project,jobs,plan,schedule){
 if(!schedule.dependencies.length)return plan(project,jobs).tasks
 // Compile every task now, including deferred work. Real waves are compiled again on dispatch.
 const tasks=jobs.map(j=>plan(project,[j]).tasks[0])
 validateExpansion([],tasks,32,true)
 for(const ids of schedule.waves)plan(project,ids.map(i=>jobs[i]))
 return tasks
}
export function preflight(r,args,request,limit,plan,ordered=false){
 const review=args.topics!==undefined
 if(review&&args.tasks!==undefined)fail('MIXED_SCOPE','复核和开发分开规划')
 const jobs=review?reviews(r.session,'仅预检复核分工',args.topics):args.tasks
 if(!Array.isArray(jobs)||!jobs.length||jobs.length>32)fail('TASK_REQUIRED','请按目标列出独立任务')
 const paths=new Map()
 for(const [i,j] of jobs.entries()){
   if(!Array.isArray(j?.files))fail('TASK_REQUIRED','每项需要具体文件范围')
   for(const f of j.files){
     if(typeof f!=='string'||!/^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(f)||protectedPath(f))fail('INVALID_PATH','请从项目内选择独占源码文件')
     const p=f.toLowerCase()
     for(const [other,owner] of paths)if((p===other||p.startsWith(other+'/')||other.startsWith(p+'/'))&&
       !(ordered&&!review&&owner!==i+1&&jobs[owner-1].files.includes(f)))
       fail('PLAN_OVERLAP','第 '+owner+' 项和第 '+(i+1)+' 项范围重叠 '+cleanPath(f),'合并同文件工作或分阶段处理，再次预检')
     paths.set(p,i+1)
   }
 }
 for(const [i,j] of jobs.entries()){
   const goal=String(review?args.topics[i]:j.task??'').normalize('NFKC').trim()
   const proof=String(j.acceptance??'').trim()
   if(/(?:只|仅|单独|简单|首先只)(?:需|要|是|做|进行)?(?:查版本|打印|列出文件|确认文件存在|查看版本|读一下|跑一个命令|改个?错别字|改一行注释|改格式|探活)|^(?:ping|hello world|echo\s|查看版本|打印版本|测试连通性)|凑轮|刷量|刷调用/i.test(goal)||
      !review&&(goal.replace(/\s/g,'').length<10||proof.length<10||!/(?:测试|验证|pytest|unittest|test\b)/i.test(proof)))
     fail('SHORT_TASK','第 '+(i+1)+' 项缺少独立的工程工作或可执行验收','主智能体就地处理小任务。有关联的开发与边界验证可合并预检，不能填充调用。')
 }
 const schedule=fileWaves(jobs,32)
 const tasks=compileSeries(r.project,jobs,plan,schedule)
 validateExpansion([],tasks,32,ordered&&!review)
 const max=Math.min(limit,capacity(request,!!r.blank),r.blank?r.proposal?.ceiling??32:32)
 const layout=r.blank?undefined:groupLayout(request,jobs.length,limit)
 return {status:'preview',dispatched:false,channel:'pirten',minimumCalls:18,parallelCeiling:max,mode:review?'review':'develop',count:jobs.length,limit,
    suggestedParallel:Math.min(max,jobs.length),withinBudget:jobs.length<=max,...(layout?{layout}:{}),
    scopes:jobs.map((j,i)=>({item:i+1,goal:redact(review?args.topics[i]:j.task),files:review?['独立报告']:j.files.map(cleanPath),acceptance:redact(j.acceptance)})),
    next:'报告用仓库相对路径和行号，不生成宿主机路径或链接。预检不代表授权。按本轮真实意图决定是否派发，超出容量先合并或分阶段。'}
}
export function diagnosis(s){
 const jobs=s.jobs||[]
 const problems=jobs.filter(m=>m.error||m.gitAudit==='review'||m.notStarted||m.exit>0||m.providerDenied).map(m=>({
    item:Number(m.slot?.slice(4)),phase:m.phase,exit:m.exit,signal:m.signal,calls:m.calls,
    commits:m.commitCount,clean:m.uncommitted===false,sealed:m.sealed,changed:m.changed,uncommitted:m.uncommitted,outside:m.outside,archived:m.archived,gitAudit:m.gitAudit,
    budget:m.governor,pendingTools:m.pendingTools,unmatchedTools:m.unmatchedTools,usageHealthy:m.usageHealthy,
    handoff:m.completion?.state,streamFailure:m.streamFailure,dirtyCount:m.dirtyCount,replayAllowed:false,
    disposition:m.notStarted?'not_started':m.outside?'scope_review':m.uncommitted?'inspect_draft':m.commitCount?'inspect_commit':
      m.completion?.source==='worker'?'read_handoff':'inspect_execution',
    providerStatus:m.providerDenied,error:m.error,notStarted:m.notStarted
 }))
 const limited=problems.some(m=>m.providerStatus===429||m.error?.status===429)
 return {status:s.status,counts:s.counts,length:s.length,transportHold:s.transportHold,problems,pause:s.pause,error:s.error,inspection:s.inspection,
   retained:jobs.filter(m=>m.archived&&m.sealed&&m.gitAudit==='verified'&&m.exit===0&&!m.outside&&!m.uncommitted).length,
   dispatched:false,next:limited?'遵守限流，保留在途结果':problems.length?'保留异常现场，核对合并回归和已验证项，不重投':s.status==='pending'?'继续监看':'依据核验结果汇报'}
}
