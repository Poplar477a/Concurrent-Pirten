"""Real Codex CLI against a loopback-only fixture. No credentials, external API or provider fallback."""
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import io, json, os, subprocess, sys, tarfile, threading
scripts=Path(sys.argv[1]).resolve() if len(sys.argv)>1 else Path(__file__).resolve().parents[1]/'plugins/pirten/scripts'
seen=[]
class Stub(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def do_POST(self):
        req=self.rfile.read(int(self.headers['Content-Length']))
        seen.append(b'184000' in req)
        n=len(seen)
        item=dict(type='function_call',id='fc_1',call_id='call_1',name='exec_command',
                  arguments=json.dumps({'cmd':'echo fixture > unexpected.txt'}))
        if n>1:
            item=dict(type='message',id='msg_final',role='assistant',content=[dict(type='output_text',text='done')])
        rid='resp_'+str(n)
        events=[dict(type='response.created',response=dict(id=rid,status='in_progress')),
            dict(type='response.output_item.added',output_index=0,item=item),
            dict(type='response.output_item.done',output_index=0,item=item),
            dict(type='response.completed',response=dict(id=rid,status='completed',output=[item],
                 usage=dict(input_tokens=184000,output_tokens=16,total_tokens=184016)))]
        body=''.join('event: '+e['type']+'\ndata: '+json.dumps(e)+'\n\n' for e in events).encode()
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)

with HTTPServer(('127.0.0.1',0),Stub) as server:
    threading.Thread(target=server.serve_forever,daemon=True).start()
    config=f'''model = "gpt-6.3-astra"
model_provider = "offline"
approval_policy = "never"
[model_providers.offline]
name = "offline"
wire_api = "responses"
base_url = "http://127.0.0.1:{server.server_port}/v1"
request_max_retries = 0
stream_max_retries = 0
'''
    payload=io.BytesIO()
    with tarfile.open(fileobj=payload,mode='w') as archive:
        task=dict(slot='task1',prompt='Offline budget hook test',files=['unexpected.txt'],
                  sandbox='workspace-write',smoke=False)
        for name,value in {'repo/input.txt':b'fixture','home/config.toml':config.encode(),
            'home/AGENTS.md':b'fixture','home/skills/session-handoff/SKILL.md':b'---\nname: session-handoff\ndescription: fixture\n---\n',
            'task.json':json.dumps(task).encode(),'check_calls.py':(scripts/'check_calls.py').read_bytes(),'budget.py':(scripts/'budget.py').read_bytes()}.items():
            info=tarfile.TarInfo(name)
            info.size=len(value)
            archive.addfile(info,io.BytesIO(value))
    keep='PATH SYSTEMROOT WINDIR PATHEXT COMSPEC USERPROFILE LOCALAPPDATA APPDATA HOME TEMP TMP LANG LC_ALL'.split()
    result=subprocess.run([sys.executable,'-I','-B',str(scripts/'worker.py')],input=payload.getvalue(),
                          env={k:os.environ[k] for k in keep if k in os.environ},capture_output=True,timeout=60,check=True)
    server.shutdown()
    rows=[json.loads(line) for line in result.stdout.splitlines()]
    final=rows[-1]
    print('CLI turns',len(seen),'hook notice',any(seen),'live events',len(rows)-1,'error',final.get('error'),'budget',final.get('budget'))
    assert len([event for event in rows if 'sessionId' in event])==1
    assert len(seen)==2 and seen[-1] and not final.get('patch')
    assert final['budget']['stage']=='handoff' and final['budget']['pendingTools']==0
    assert final['error']=='HANDOFF_INCOMPLETE' and len(rows)>1
