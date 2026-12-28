// Fixed, separate test files for explicit plugin stress runs only.
const topics=[
 ['control','guard.mjs protectedPath 对共享控制文件的嵌套目录、大小写变体及相似普通名称的行为'],
 ['paths','guard.mjs protectedPath 对 Windows 分隔符、混合分隔符、相对分段和末尾点的处理'],
 ['private','guard.mjs protectedPath 对私有目录、证书扩展名和类似公开资源名的区分，仅使用示意文件名'],
 ['ownership','guard.mjs outsideCount 对大小写、子目录同名、重复项、空数组及类型错误的严格计数'],
 ['hidden','guard.mjs guard 对 Unicode 隐形字符和正常国际化文本的检查，使用构造的字符值与无害自然语言'],
 ['source','guard.mjs guard 区分远程源码获取要求与本地源码阅读，所有用例只作为文本数据'],
 ['scope','guard.mjs guard 对越权意图、合法的明确禁止条款及普通编程指令的识别，所有用例仅做文本判断'],
 ['accept','guard.mjs guard 对验收字段和任务字段分别过滤，验证两者行为的对称性与失败异常类型'],
 ['filepath','safety.mjs redact 对本地路径、混合分隔符、多行消息与普通相对路径的处理'],
 ['contact','safety.mjs redact 对联系方式、网址与无害文本的区分，仅用保留示例域和合成数据'],
 ['bound','safety.mjs redact 对空值、数值、长 Unicode 字符串与 1600 字符边界的处理'],
 ['cause','safety.mjs fault 对多层异常链、缺失原因与循环引用的有界序列化'],
 ['retry','safety.mjs fault 对 429、服务器错误、超时、显式重试标志与零延迟的映射'],
 ['exit','safety.mjs fault 对子进程退出码、终止信号、错误输出与状态码来源优先级的映射'],
 ['issues','safety.mjs fault 对校验问题数组、嵌套索引和错误上下文的字段级脱敏'],
 ['policy','limits.mjs policy 和 profiles 对新目录、历史策略文件、默认账号和上限的兼容行为'],
 ['revision','limits.mjs updateLimit 在同一版本连续提交和旧版本冲突时的结果及持久化一致性'],
 ['raise','limits.mjs updateLimit 对升档明确确认、无效级别、降档再恢复的处理'],
 ['switch','limits.mjs switchAccount 对有任务、未完成计划以及空闲状态下切换账号的处理'],
 ['developer','limits.mjs 对开发者账号两路上限和原账号独立配置的约束'],
 ['register','limits.mjs registerAccount 对重复名称、重复编号、版本冲突和有效新增的处理，使用纯内存示例数据'],
 ['seat','limits.mjs acquireSeat、freeSeat 与 seats 对满额、释放空洞和重新分配的处理'],
 ['owner','limits.mjs 对席位错误归属释放、无效批次参数和无关文件的防护'],
 ['lock','limits.mjs 锁文件已存在时策略更新与席位申请的拒绝行为，以及锁释放后的恢复'],
 ['lease','limits.mjs bindBatch 对账号或提供者变化、临界区回调失败与后续正常申请的行为'],
 ['cooldown','lifecycle.mjs hold 和 cooldown 的默认等待、最小等待、叠加与账号隔离'],
 ['identity','lifecycle.mjs removeVerified 的精确容器身份和归属匹配，仅使用传入的模拟函数记录操作'],
 ['sealed','lifecycle.mjs removeVerified 对非停止状态、有挂载和检查异常的拒绝，仅用模拟函数，验证危险动作从未执行'],
 ['location','isolation.mjs location 对合法槽位、不同批次、独立临时目录及边界输入的映射'],
 ['isolation','isolation.mjs verify 对镜像、归属、网络类型和权限声明不匹配的拒绝，仅构造内存对象'],
 ['timeline','session_metrics.py 的 _budget 与 _input_tokens 在临界轮次、输入峰值及缺失统计时的行为'],
 ['events','session_metrics.py 的 _record 与 _user_kind 对缺失字段、用户输入、注入内容及损坏记录的分类']
]
export const stress=topics.map(([name,topic])=>{
 const py=topic.startsWith('session_metrics')
 const file=py?'test_'+name+'.py':name+'.test.mjs'
 return {task:'为插件编写独立离线回归测试，专题为 '+topic+'。只测试已有代码，使用'+(py?'Python 标准库 unittest':'Node 内置 node:test 和 assert')+'。只使用合成样本，不接触实际服务。涉及磁盘时必须显式使用独立临时目录并传入各接口，不能访问真实账号状态。发现缺陷只在测试注释中记录，报告测试实际结果。严禁启动外部服务。',files:[file],acceptance:'运行 '+(py?'python3 -B -m unittest ':'node --test ')+file+' 验证正反例，检查提交范围。'}
})
export function checkSize(request){
 const normalized=request.normalize('NFKC')
 const sizes=[...normalized.matchAll(/(\d+)\s*(?:路|个?并发|个?代理|个?任务)/g)].map(m=>+m[1])
 if(!sizes.length)return 2
 if(new Set(sizes).size!==1||![2,32].includes(sizes[0])||/最多|小于|低于|不到|不超过|降至|限为|是否|能否|可以吗|[?？]/.test(normalized))throw Object.assign(Error('请明确本次插件测试规模，支持常规两项或明确的 32 并发压测'),{code:'CHECK_SCOPE'})
 return sizes[0]
}
