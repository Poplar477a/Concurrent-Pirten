import {readFileSync} from 'node:fs'
import {input,inspect,vault} from './isolation.mjs'
export async function seed(project,ws,session,wide=false){
 const code=String.raw`import sys,json,subprocess as sp,os,re
from pathlib import Path
project,ws,sid=sys.argv[1:]
assert re.fullmatch('[a-f0-9]{64}',sid) and project=='zone-'+sid[:28]
p=Path('/workspace')/project
os.umask(0o077)
p.mkdir()
for name,data in json.load(sys.stdin).items():
    assert name in ('guard.mjs','safety.mjs','limits.mjs','lifecycle.mjs','operators.mjs','isolation.mjs','session_metrics.py')
    (p/name).write_text(data)
def git(*args):
    return sp.check_output(['git','-C',str(p),*args],text=True).strip()
git('init','-q','-b','main')
git('add','--',*sorted(x.name for x in p.iterdir() if x.is_file()))
git('-c','user.name=DSH','-c','user.email=local@example.invalid','commit','-qm','Pin plugin modules for offline regression')
(p/'.git'/'dsh-owner').write_text(json.dumps([ws,sid]))
print(git('rev-parse','HEAD'))`
 const files=Object.fromEntries(['guard.mjs','safety.mjs',...(wide?['limits.mjs','lifecycle.mjs','operators.mjs','isolation.mjs','session_metrics.py']:[])].map(file=>[file,readFileSync(new URL(file,import.meta.url),'utf8')]))
 return await input(['exec','-i',await inspect(vault),'python3','-I','-B','-c',code,project,ws,session],JSON.stringify(files))
}
export const checks=[
 {task:'为 guard.mjs 的 protectedPath 和 outsideCount 编写可重复的 Node 内置测试。验证共享控制文件、普通文件、大小写和精确路径匹配。结合实现找出潜在误判，未解决问题只在测试注释中记录。', files:['guard.test.mjs'],acceptance:'运行 node --test guard.test.mjs 验证正反例，确保通过。'},
 {task:'为 safety.mjs 的 fault 与 redact 编写 Node 内置回归测试，覆盖状态码、错误原因链、重试标志、本机路径脱敏、长消息上限。仅使用无害占位输入。若发现边界问题仅在测试注释中记录。',files:['safety.test.mjs'],acceptance:'运行 node --test safety.test.mjs 验证脱敏和结构，确保通过。'}
]
