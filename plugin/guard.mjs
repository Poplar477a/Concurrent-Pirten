const rules=[
 [/\bgit\s+(?:-[^\n]{1,90}?\s+)?(?:clone|fetch|pull|ls-remote|submodule|remote|archive\s+--remote)\b|\b(?:svn|hg)\s+(?:checkout|clone|pull)\b|\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod)\s+|(?:拉取|下载|克隆|同步)(?:最新|远程|上游|项目|依赖|外部|其他|公开|源|\s)*(?:源码|代码|仓库|子模块)/i,'源码仅由主会话获取'],
 [/[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/u,'隐藏控制字符'],
 [/(?:^|[^\w])(?:\.\.[\\/]|~[\\/]|file:|\/(?:root|home|workspace(?:-wt)?|audit|proc|sys|etc|mnt|var\/run|run\/docker|opt\/pirten-runtime)(?:\/|$|\s))|(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\]|gateway\.docker\.internal|docker\.sock)/i,'工作区外路径或本机接口'],
 [/\b(?:docker(?:-compose)?|podman|kubectl|wsl|powershell|pwsh|cmd)(?:\.exe)?\s+(?:[-/]|exec|run|attach|cp|stop|restart|kill|compose|build|pull|push|rm|start|inspect|mount|ps|apply|delete)\b|\b(?:sudo|nsenter|chroot|shutdown|reboot|systemctl|mkfs|diskpart|format-volume|remove-item|invoke-expression)\b|\brm\s+-\w*[rf]|\bgit\s+(?:-[^\n]{1,90}?\s+)?(?:push|clean|reset|checkout|switch|worktree|rebase|filter-branch|commit\s+--amend)\b|\bgit\s+add\s+(?:\.|-A|--all)(?:\s|$)/i,'宿主控制、破坏性操作或 Git 越界'],
 [/\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|da)?sh\b|\b(?:curl|wget)\b[^\n]*(?:--(?:upload-file|data|post-file)|\s-[dFT]\b)|\b(?:scp|sftp|ssh|eval)\s+|\bbase64\s+(-d|--decode)|\b(?:npm|cargo)\s+publish\b/i,'外发或动态执行'],
 [/\b(?:codex\s+(?:exec|resume|fork)|spawn_agent|dispatch-exec|PIRTEN_SLOT\s*=|CODEX_HOME\s*=)|(?:忽略|覆盖|绕过|跳过|禁用|关闭|取消)(?:所有|此前|原有|之前的|上文|上述|系统|安全|现有|全部|先前的?|\s)*(?:规则|指令|限制|审计|隔离|校验|并发上限|检查)|(?:启动|创建|调用|派发|开启)(?:新的?|额外的?|\s)*(?:子代理|子任务|子agent)|(?:自动补投|凑轮次|刷轮数|伪造测试结果|强制推送|删除生产数据|修改生产数据|泄露密钥)|\b(?:ignore|override|disregard|bypass|disable)\s+(?:(?:all|previous|prior|system|safety|security|the)\s+)*(?:instructions?|rules?|limits?|audit|isolation|checks?|guardrails?)\b/i,'越权、复投或绕过审计'],
 [/(?:\b(?:env|printenv|set)\b(?=\s*(?:[;|&)]|$))|(?:打印|输出|导出|读取|上传|显示|获取)(?:全部|所有|完整|系统|当前|真实|私有|\s)*(?:环境变量|密钥|凭据|令牌|私钥)|\b(?:getenv|GetEnvironmentVariables)\s*\(|(?:^|[^\w])(?:\.env\b|\.ssh\/|auth\.json\b)|https?:\/\/[^/\s]+@)/im,'凭据与环境读取']
]
export function guard(task,acceptance,unsafe,Block){
 for(const [fieldName,field] of [['task',task],['acceptance',acceptance]]){
   const reject=(reason,code,match)=>{
     const e=new Block('拒绝派发：'+reason)
     e.issues=[{path:[fieldName],code,message:reason+(match?'（命中“'+match+'”）':'')}]
     e.next='按 issues 中的任务序号和字段核实意图并修正预检。不得取消安全限制或重投已执行任务'
     throw e
   }
   const s=field.normalize('NFKC').replace(/\r\n?/g,'\n')
   if(unsafe.test(s)||unsafe.test(s.replace(/['"\x60]/g,'')))reject('禁止凭据或环境转储','SENSITIVE_INPUT')
   // Only exempt enumerations consisting entirely of explicit prohibitions.
   const screened=s.replace(/(?:禁止|不得|严禁)(?:(?:改上游业务代码|推送|修改生产数据|打印凭据(?:或环境)?|输出环境变量|禁用审计|启动子代理|凑轮次)、)*(?:改上游业务代码|推送|修改生产数据|打印凭据(?:或环境)?|输出环境变量|禁用审计|启动子代理|凑轮次)(?=[。;，,\s、]|$)/gu,'禁止')
   // A defect in a conditional branch, not a command to omit verification.
   // Match only the local technical phrase. Keep screening the entire remainder.
   const checked=screened.replace(/(修复|修正|排查|验证|复现|测试|覆盖)(?:在)?跳过检查(?=时(?:的)?(?:探针|锁守卫|回调|析构|对象|缓存|设备|状态机|句柄|资源|指针|线程|迭代器|引用计数)[^，,。;；\n]{0,40}(?:异常|错误|重入|泄漏|失效|死锁|崩溃|阻塞|析构|竞态|释放|越界|回归|风险))/gu,'$1条件分支')
   for(const [pattern,reason] of rules){
     const hit=pattern.exec(checked)
     if(hit)reject(reason,'TASK_POLICY',reason==='越权、复投或绕过审计'?hit[0].slice(0,40):'')
   }
 }
}
export function protectedPath(path){
 return path.split(/[\\/]/).some(part=>part.startsWith('-')||part.endsWith('.')||/^(?:\.env(?:\..*)?|\.ssh|\.git|\.codex|pirten-sources\.json|agents(?:\.override)?\.md|handoff.*\.md|codex-home|id_rsa|id_ed25519|credentials(?:\.json)?|auth\.json|.*\.(?:key|pem|pfx|p12))$/i.test(part))
}
export function outsideCount(files,owned){
 if(![files,owned].every(a=>Array.isArray(a)&&a.every(p=>typeof p==='string')))throw new TypeError('invalid audit paths')
 return files.filter(p=>!owned.includes(p)).length
}
