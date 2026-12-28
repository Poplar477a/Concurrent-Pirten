import {protectedPath} from './guard.mjs'
import {fail} from './safety.mjs'

const pluginPrefix=/^(?:请)?(?:运行|测试|执行)?插件(?:自身)?(?:隔离)?(?:并发)?(?:测试|压测|回归)[，,。:：\s]+/
export function stagedPlugin(request){
 return typeof request==='string'&&pluginPrefix.test(request.trimStart())
}
export function stagedBody(request){
 return stagedPlugin(request)?request.trimStart().replace(pluginPrefix,''):request
}

// Match the complete instruction. Quoted, conditional or mixed requests confer no authority.
const approval=/^(?:确认)?(?:(?:这次|本次|初步)?(?:试跑|试验|试运行|测试|验证))?(?:已(?:经)?)?(?:合格|通过)(?:了)?$/
const increase=/^(?:请|麻烦)?(?:帮我)?(?:把|将)?(?:(?:并发|并行)(?:数|度|数量)?)?(?:加到|增加到|增加至|提到|提高到|提升到|扩到|扩至|扩大到|扩容到|扩容至|升到|升至)(?:并发|并行)?#(?:路|个)?(?:并发|并行)?$/
const runner=/^(?:请|麻烦)?(?:(?:在|用|通过|使用)?codexexec(?:里面|里|中)?)?(?:帮我|给我)?(?:代发|派发|分发|执行)?[,]?/
const targetClause=/^(?:把|将)?(?:(?:并行|并发)(?:度|数|数量)?(?:开到|开至|设为|设置为|调到|到|开|为|至)?#(?:路|个(?:任务|会话|代理)?)?|(?:开到|开|用)?#(?:路|个)?(?:并发|并行))$/
const trial=/^(?:先|先行)?(?:进行)?(?:初步|小规模)?(?:尝试|试跑|试运行|试一下|试一试|测试|验证)(?:一下|一个|一次|一条)?(?:,?(?:确认|验证|看看)(?:一下)?(?:能|可以|能够)?(?:正常|顺利)?(?:通过|运行|执行))?$/
export function parallelIntent(request){
 if(typeof request!=='string'||request.length>512)return null
 const normalized=request.normalize('NFKC').toLowerCase().trim()
 if(/\d\s+\d/.test(normalized))return null
 const s=normalized.replace(/[ \t]+/g,'').replace(/[。!.]$/,'')
 if(approval.test(s))return {type:'approve'}
 const digits=s.match(/[0-9]+/g)
 if(digits?.length!==1||!['4','8','16','32'].includes(digits[0])||s.includes('#'))return null
 const target=Number(digits[0])
 const command=s.replace(digits[0],'#')
 if(increase.test(command))return {type:'expand',target}
 const parts=command.replace(runner,'').split(/[,。]/)
 if(parts.length<2||parts.length>3||parts.some(part=>!part))return null
 if(targetClause.test(parts[0])&&trial.test(parts.slice(1).join(','))||
    trial.test(parts[0])&&parts.length===2&&targetClause.test(parts[1]))return {type:'pilot',target}
 return null
}

// A rejected staged request must never fall through to ordinary dispatch defaults.
const example=/例如|举例|示例|比如|打个比方|假设|假如|如果|引用|原话|转述|上次说|之前说|仅讨论|只讨论|只想知道|[“”「」『』‘’"\x60]|(?:^|\n)\s*>/u
const stagedFragment=/codexexec|代发|试跑|试运行|初步尝试|分阶段|先试|先进行(?:一次)?尝试|确认能正常通过|合格了|(?:并发|并行)(?:数|度|数量)?(?:开到|开至|提高到|升至|提升到|加到|调到|扩到|设置?为|\d)|(?:加到|扩容到|扩大至|增至|增加到|扩到|提到)\d+(?:路|个)?(?:并行|并发)/
const progress=/进度(?!条|面板|显示|组件)|进展|到哪(?:了|一步)|怎么样了|还剩|完成了多少|还有多少|完成情况|运行情况|执行情况|派发情况|当前状态|最新状态|(?:查|看|检查|确认|汇报|任务|执行|测试|运行|试跑|批次|并发|部署|开发|准备|构建|工作区|隔离区).{0,10}状态|(?:完成|结束|通过|启动|成功|执行|提交|跑完|做完|好了|发出|派发|扩容|失败)(?:了|过)?(?:吗|么|没|没有|如何|\?)/
const question=/\?|是否|能否|可否|可以吗|能不能|可不可以|有没有|要不要|是不是|怎么|如何|为什么|多少|几路|[吗么呢]([。!]|$)/
const execution=/并发|并行|插件|派发|加到|压测|试跑|扩容|开发|批次|任务|启动|执行|调度|部署|拉取|同步|开工|完成|提交|继续|运行|测试通过|回归通过/
// A count is a budget on an explicit implementation request, not a staged expansion.
export const capacityClause=/(?:并发|并行)(?:数量|数|度|上限)?(?:为|开到|开至|开|到|设为|设置为|[:=])?(\d+)(?:路|个)?/
export function dispatchInquiry(request){
 if(typeof request!=='string'||!request.trim())return true
 if(parallelIntent(stagedBody(request)))return false
 const s=request.normalize('NFKC').toLowerCase().replace(/[ \t]/g,'')
 if(example.test(s)||progress.test(s))return true
 const job=/(?:实现|修复|修改|开发|编写|添加|加入|重写|复核|交叉检查|审查|review|implement|fix|build)/.test(s)&&!question.test(s)&&!/(?:待定|稍后|先等等|暂缓|取消|先别|仅讨论|或者|还是)/.test(s)
 const body=job?s.replace(new RegExp(capacityClause.source,'g'),''):s
 if(stagedFragment.test(body))return true
 if(!question.test(s))return false
 // A technical question followed by a separate imperative grants a read-only investigation.
 const directive=s.match(/(?:^|[，,。;；!\n])(?:请|帮我)?(?:派遣|派发|安排)(?:并发|并行)(?:研究|分析|复核|审查)[^，,。;；!\n]*[。!]?$/)
 if(directive&&/https:\/\/(?:github\.com|gitlab\.com|gitee\.com)\//.test(s)&&!question.test(directive[0])&&!/(?:是否|能否|能不能|可否|要不要|如果|只问|不派|禁止|暂缓|取消|先别|不要|停止|不执行|只讨论)/.test(s))return false
 // Technical questions about an implementation can legitimately request a read-only review.
 return execution.test(s)||!/(?:检查|复核|分析|研究|评估|验证|审查|支持|实现路径|排查|定位|review|investigate)/.test(s)
}

// Revocation is sticky for this grant. A later approval cannot undo it.
const revoke=/^(?:停|等等|等一下|不|不用了|不行|不要了|不可以)[。!]*$|取消|暂停|暂缓|先停|停止|停下|停掉|终止|中止|放弃|作废|搁置|撤回|撤销|算了|先等等|先等一下|拒绝|不(?:同意|批准|授权|接受|确认|允许)|(?:不|未|没|没有)(?:通过|合格)/
const forbid=/(?:不要|别|禁止|不许|无需|不再|不用|不得|先不|暂不|不能|不准|请勿|不)(?:再|继续|进行|自动|新|额外)*(?:执行|启动|开|跑|派发|代发|发起|提交|接续|继续|做|测试|扩容|增加|提高|加到|修改|改|写|开发|动|切换|调用|消耗|用额度)/
const scopeChange=/换(?:个|一个|其他|别的)?(?:项目|目标|方向|任务|账号|账户|平台|模型|仓库|需求)|另(?:一个|外的?)项目|新项目|重新(?:规划|设计|分析|确定)|(?:更改|改变|变更|修改|调整|切换|更换|缩小|扩大|重定).{0,8}(?:范围|目标|需求|方案|项目|方向|计划|任务|平台|账户|账号|模型|模式|并发)|(?:范围|目标|需求|方案|计划)(?:有变|变了|变更|改变|调整)|改成|改为|换成|改做|转为|转到|切换到|降到|降至|减少并发/
const readOnly=/只读|(?:先|仅|只)(?:做|要|允许|需要|进行)?(?:分析|复核|检查|讨论|研究|设计|评估|审查)|只做|仅限/
const passiveStatus=/^(?:请问|查看|检查|确认|看看|查询|请帮我查一下)?(?:当前|现在|任务|是否|是不是|已经|还在|还|被|已)*(?:暂停|取消|停止|终止|中止|放弃|拒绝|(?:不|未|没有|没)(?:合格|通过))(?:了|状态)?(?:吗|么|没|没有)?\??$/
export function cancelledAfter(requests){
 return Array.isArray(requests)&&requests.some(request=>{
   if(typeof request!=='string')return false
   const text=request.normalize('NFKC').replace(/\s+/g,'').replace(/“[^”]*”|「[^」]*」|"[^"]*"|\x60[^\x60]*\x60/g,'')
   return text.split(/[,。;!]/).some(s=>{
     if(!s||passiveStatus.test(s)&&question.test(s))return false
     const intent=s.replace(/(?:不要|不用|无需|不能|不必|不|别)(?:暂停|取消|停止|放弃|换项目|改变范围|改范围|修改范围)/g,'')
     if(revoke.test(intent)||forbid.test(intent)||scopeChange.test(intent))return true
     return readOnly.test(intent)&&!progress.test(intent)
   })
 })
}

// Capacity is the remaining allowance for additions, independent of the hard combined cap.
export function validateExpansion(oldTasks,newTasks,capacity,ordered=false){
 if(!Array.isArray(oldTasks)||!Array.isArray(newTasks)||!newTasks.length)
   fail('INVALID_TASK','请提供明确的已有计划和非空新增任务列表')
 if(!Number.isInteger(capacity)||capacity<1||capacity>32||newTasks.length>capacity||oldTasks.length+newTasks.length>32)
   fail('FANOUT','新增任务数超出本轮授权或总任务数超过 32')
 const tasks=new Set(),files=new Map(),directories=new Map()
 for(const item of [...oldTasks,...newTasks]){
   const task=item?.task,paths=item?.owned_files
   if(typeof task!=='string'||!task.trim()||task.length>8000||!Array.isArray(paths)||!paths.length||paths.length>48)
     fail('INVALID_TASK','任务正文或独占文件清单无效')
   const key=task.normalize('NFKC').toLowerCase().replace(/\s+/g,'')
   if(tasks.has(key))fail('TASK_DUPLICATE','已有计划和新增计划中的任务不得重复')
   tasks.add(key)
   for(const path of paths){
     if(typeof path!=='string'||path.length>180||!/^\w[\w.-]*(?:\/\w[\w.-]*)*$/.test(path)||protectedPath(path))
       fail('INVALID_TASK','独占文件必须是允许的仓库相对路径')
     const lower=path.toLowerCase()
     if(files.has(lower)&&(!ordered||files.get(lower)!==path)||directories.has(lower))fail('FILE_OVERLAP','独占文件与其他文件或目录重叠')
     for(let i=path.indexOf('/');i>=0;i=path.indexOf('/',i+1)){
       const dir=path.slice(0,i),folded=lower.slice(0,i)
       if(files.has(folded)||directories.has(folded)&&directories.get(folded)!==dir)
         fail('FILE_OVERLAP','独占文件的父目录与其他文件冲突或大小写不一致')
       directories.set(folded,dir)
     }
     files.set(lower,path)
   }
 }
 return true
}
