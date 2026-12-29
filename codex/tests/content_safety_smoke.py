"""Explicit offline CLI proof. All HTTP stays on loopback and uses synthetic data.

Run separately from the default regression. --parallel 32 runs 32 isolated CLI
processes against the local fixture and never calls a model provider.
"""
import argparse
import base64
import concurrent.futures
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading

ROOT=Path(__file__).resolve().parents[2]
SCRIPTS=ROOT/'codex/plugins/pirten/scripts'
sys.path.insert(0,str(SCRIPTS))
import budget

# Compose samples at runtime so the test's source is safe to inspect.
SAMPLES=[b'sk-'+b'x'*16,b'Bearer '+b'x'*20,
         b'-----BEGIN '+b'RSA PRIVATE KEY-----',
         b'https://'+b'user:fixture@'+b'example.invalid/path',b'api_key = "'+b'x'*20+b'"',
         b'password='+b'x'*20]
tool_kind='command'
state=[]
lock=threading.Lock()


class Stub(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def do_POST(self):
        size=int(self.headers.get('Content-Length','0'))
        body=self.rfile.read(size)
        sensitive=any(sample in body for sample in SAMPLES) or b'x'*20 in body
        case=re.search(rb'CASE_([0-9]+)',body)
        sample=SAMPLES[int(case[1])%len(SAMPLES)] if case else SAMPLES[0]
        stage=2 if b'call_sensitive' in body else 1 if b'call_clean' in body else 0
        notice=b'ISOLATED_CONTENT_REVIEW' in body
        with lock:
            state.append(dict(stage=stage,sensitiveForwarded=sensitive,notice=notice,
                              cleanForwarded=b'OFFLINE_SAFE_RESULT' in body))
        if stage<2:
            python='python' if os.name=='nt' else 'python3'
            command='echo OFFLINE_SAFE_RESULT' if stage==0 else (
                python+' -c "import base64; print(base64.b64decode(\''+
                base64.b64encode(sample).decode()+'\').decode())"')
            item=dict(type='function_call',id='fc_'+str(stage),
                      call_id='call_clean' if stage==0 else 'call_sensitive',
                      name='exec_command',arguments=json.dumps(dict(cmd=command)))
            if tool_kind=='exec':
                item=dict(type='custom_tool_call',id='fc_'+str(stage),
                    call_id='call_clean' if stage==0 else 'call_sensitive',name='exec',
                    input='const result = await tools.exec_command('+json.dumps(dict(cmd=command))+'); text(result.output);')
        else:
            item=dict(type='message',id='msg_final',role='assistant',
                      content=[dict(type='output_text',text='Offline verification completed')])
        rid='resp_'+str(stage)
        events=[dict(type='response.created',response=dict(id=rid,status='in_progress')),
                dict(type='response.output_item.added',output_index=0,item=item),
                dict(type='response.output_item.done',output_index=0,item=item),
                dict(type='response.completed',response=dict(id=rid,status='completed',output=[item],
                    usage=dict(input_tokens=100,output_tokens=16,total_tokens=116)))]
        data=''.join('event: '+event['type']+'\ndata: '+json.dumps(event)+'\n\n'
                     for event in events).encode()
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def check(index,port,cli):
    with tempfile.TemporaryDirectory(prefix='pirten-content-proof-') as directory:
        root=Path(directory).resolve()
        home=root/'home'
        work=root/'repo'
        home.mkdir()
        work.mkdir()
        (root/'budget.py').write_bytes((SCRIPTS/'budget.py').read_bytes())
        (root/'content_safety.py').write_bytes((SCRIPTS/'content_safety.py').read_bytes())
        (home/'hooks.json').write_text(budget.hooks(root,standalone=True))
        (home/'config.toml').write_text('''model = "gpt-6.3-astra"
model_provider = "offline"
approval_policy = "never"
[model_providers.offline]
name = "offline"
wire_api = "responses"
base_url = "http://127.0.0.1:'''+str(port)+'''/v1"
request_max_retries = 0
stream_max_retries = 0
''')
        keep='PATH SYSTEMROOT WINDIR PATHEXT COMSPEC USERPROFILE LOCALAPPDATA APPDATA HOME TEMP TMP LANG LC_ALL'.split()
        env={k:os.environ[k] for k in keep if k in os.environ}
        env['CODEX_HOME']=str(home)
        result=subprocess.run([cli,'exec','--no-subagents','--dangerously-bypass-hook-trust',
            '--sandbox','danger-full-access','--skip-git-repo-check','-'],
            input=('Offline content guard verification CASE_'+str(index)).encode(),cwd=work,env=env,
            capture_output=True,timeout=90)
        # Never print CLI output. The synthetic blocked result can remain in its
        # isolated local transcript even though it is absent from outgoing HTTP.
        return dict(slot=index+1,exit=result.returncode,
                    blockedNotice=b'ISOLATED_CONTENT_REVIEW' in result.stderr)


def main():
    global tool_kind
    parser=argparse.ArgumentParser()
    parser.add_argument('--parallel',type=int,default=1,choices=range(1,33))
    parser.add_argument('--tool-kind',choices=('command','exec'),default='command')
    args=parser.parse_args()
    tool_kind=args.tool_kind
    cli=shutil.which('codex.exe' if os.name=='nt' else 'codex')
    if not cli:
        raise SystemExit('CODEX_NOT_FOUND')
    with ThreadingHTTPServer(('127.0.0.1',0),Stub) as server:
        threading.Thread(target=server.serve_forever,daemon=True).start()
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.parallel) as pool:
            rows=list(pool.map(lambda i:check(i,server.server_port,cli),range(args.parallel)))
        server.shutdown()
    stages={str(i):sum(row['stage']==i for row in state) for i in range(3)}
    ok=(len(rows)==args.parallel and all(row['exit']==0 and row['blockedNotice'] for row in rows)
        and not any(row['sensitiveForwarded'] for row in state)
        and stages=={str(i):args.parallel for i in range(3)}
        and all(row['notice'] and row['cleanForwarded'] for row in state if row['stage']==2))
    print(json.dumps(dict(ok=ok,parallel=args.parallel,toolKind=tool_kind,requests=len(state),stages=stages,
                         sensitiveForwarded=any(row['sensitiveForwarded'] for row in state),
                         providerRequests=0,slots=rows)))
    return 0 if ok else 1


if __name__=='__main__':
    sys.exit(main())
