const maa=/(?:^|[^a-z0-9_])maa(?![a-z0-9_])|MaaAssistantArknights|明日方舟/i
const source=/(?:拉取|获取|下载|更新|同步|克隆)(?:[^。！？，,\n]{0,38})(?:源码|代码|仓库|MAA|上游)|(?:源码|代码|仓库).{0,8}(?:拉取|同步|更新)/i
const build=/(?:构建工具|编译工具|构建环境|编译环境|工具链|配置.{0,10}cmake)/i
const authorizeAgent=/^(?:(?:源码)?(?:拉取|同步|获取))?由(?:dsh|deepseekharness)(?:执行|进行|负责|完成|拉取)?[。！!]?$/i
const deny=/只查|只读状态|暂缓|暂时不|别再|未授权|不要|不用|不准|不能|不许|别再|别拉|不拉|不执行|无需|暂不|先不|禁止|停止|取消|只(?:想|做|看|问|讨论|检查)|仅(?:限|问|讨论|查询|检查)|例如|举例|比如|假设|是否|能否|可以吗|如何拉取|怎么拉取|为什么|进度|状态|禁止派发|[？?]/
export function requestIntent(ctx,r={},bound=false){
 const s=ctx.request.normalize('NFKC').replace(/\s+/g,'')
 const affirmative=s.replace(/(?:暂时|暂)?(?:先)?(?:不要|禁止|不)(?:派发|派遣|下发|改文件|改代码|改源码)(?![\u4e00-\u9fff]*?(?:拉取|更新|同步|克隆))/g,'').replace(/(?:请勿|不要|不许|不得|禁止|不)(?:修改|改动|写入|开发)(?:业务|项目)?(?:代码|文件|源码)/g,'').replace(/(?:不要|无需|禁止|不)(?:派发|启动)(?:业务|开发|复核)(?:任务)?/g,'')
 const named=maa.test(s)
 const other=/换项目|另一个项目|其他项目|其它项目|别的项目|https?:|git@|MaaFramework/i.test(s)
 const known=!other&&(named||ctx.priorMAA||r?.maa||bound)
 const direct=source.test(s)&&(named||/^(?:请|帮我|继续|重新|再|先|由DSH|DSH|进行|，)*(?:(?:拉取|获取|下载|更新|同步|克隆)(?:当前|官方|上游|最新|项目|的)*(?:源码|代码|仓库|上游)|(?:源码|代码|仓库)(?:拉取|同步|更新))/i.test(s))
 const follow=authorizeAgent.test(s)&&(ctx.priorFetch||r?.sync?.requested)
 const briefFetch=/^(?:请|继续|再|重新)?(?:拉取|同步|获取)(?:官方|上游|最新|的)*(?:源码|代码|仓库)[。！!]?$/i.test(s)
 const setup=!!(build.test(s)||((follow||briefFetch)&&ctx.priorBuild&&ctx.priorFetch))
 const toolRequest=setup&&/配置|准备|安装/.test(s)&&!/(?:如何|怎么|什么|检查|研究|分析|复核)/.test(s)&&(ctx.priorFetch||r?.sync?.requested)
 const match=!!(known&&!deny.test(affirmative)&&(direct||follow||toolRequest))
 return {maa:!!known,source:match,setup,preparing:match,
   onlyPreparation:!!(match&&(!/(?:立即|然后|随后|接着|完成后|并)(?:研究|分析|复核)/.test(s)||/准备研究/.test(s)))}
}
export function stageDecision(action,ctx,r,bound){
 const intent=requestIntent(ctx,r,bound)
 if(action==='sync'){
   if(!intent.source)return 'NO_SOURCE_REQUEST'
   if(r?.sync?.turn===ctx.turn||['pending','unknown'].includes(r?.sync?.state))return 'CACHED'
   return 'SYNC'
 }
 if(action==='review'||action==='develop'){
   if(intent.preparing&&(!r?.sync||r.sync.turn!==ctx.turn))return 'PREPARE_FIRST'
   if(r?.sync&&r.sync.state!=='ready')return 'SOURCE_UNAVAILABLE'
   if(intent.onlyPreparation)return 'PREPARATION_ONLY'
   if(r?.sync?.build?.missing?.length&&/编译|构建/.test(ctx.request))return 'BUILD_UNAVAILABLE'
 }
 return 'CONTINUE'
}
