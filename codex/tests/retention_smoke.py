"""Explicit offline integration check with Docker, the real CLI and a loopback-only stub."""
from pathlib import Path
import json
import os
import sys
import tempfile
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root/'plugins/pirten/scripts'))
import pirten as p
import retention as r

# Install a fresh server on each container start. The fixture has no external network.
server = r'''
import json, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_POST(self):
        self.rfile.read(int(self.headers['Content-Length']))
        item=dict(type='message',id='msg_final',role='assistant',content=[dict(type='output_text',text='done')])
        events=[dict(type='response.created',response=dict(id='resp',status='in_progress')),
            dict(type='response.output_item.added',output_index=0,item=item),
            dict(type='response.output_item.done',output_index=0,item=item),
            dict(type='response.completed',response=dict(id='resp',status='completed',output=[item],
                 usage=dict(input_tokens=12345,output_tokens=16,total_tokens=12361)))]
        body=''.join('event: '+e['type']+'\ndata: '+json.dumps(e)+'\n\n' for e in events).encode()
        self.send_response(200)
        self.send_header('Content-Type','text/event-stream')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)
server=HTTPServer(('127.0.0.1',18799),Stub)
threading.Thread(target=server.serve_forever,daemon=True).start()
'''
config = '''model = "gpt-6.3-astra"
model_provider = "offline"
approval_policy = "never"
[model_providers.offline]
name = "offline"
wire_api = "responses"
base_url = "http://127.0.0.1:18799/v1"
request_max_retries = 0
stream_max_retries = 0
'''
original = p.command
created = set()


def offline(args, *rest, **kwargs):
    if args[:2] == ['docker', 'create']:
        args = list(args)
        args[args.index('--network')+1] = 'none'
        args[-1] = server + args[-1]
        result = original(args, *rest, **kwargs)
        created.add(result.decode().strip())
        return result
    if args[:2] == ['docker', 'rm']:
        assert args[2] in created
        result = original(args, *rest, **kwargs)
        created.remove(args[2])
        return result
    return original(args, *rest, **kwargs)


def test(directory, image):
    repo = directory/'repo'
    repo.mkdir()
    def invoke(*args):
        with patch.object(sys, 'argv', ['pirten', '--repo', str(repo), *args]):
            return p.main()
    p.HOME = directory/'private'
    p.git(repo, 'init', '-q')
    (repo/'README.md').write_text('offline test')
    p.git(repo, 'add', 'README.md')
    p.git(repo, '-c', 'user.name=Example', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test')
    invoke('--image', image, 'init', 'docker')
    plan = p.read(root/'examples/plan.json')
    plan['tasks'] = plan['tasks'][:1]
    plan['parallel'] = 1
    p.write(directory/'plan.json', plan)
    a = invoke('run', str(directory/'plan.json'))
    def check(report, expected):
        row, = report['tasks']
        print('usage', row.get('calls'), 'error', row.get('error'), 'indexed', row.get('sessionRecorded'))
        assert row.get('sessionRecorded') and row.get('sealedAt')
        assert row['calls'] == row['budget']['calls'] == expected
        assert row['error'] == 'HANDOFF_INCOMPLETE' and not row['handoffExists'] and not row.get('patch')
    check(a, 1)
    first, = invoke('sessions')['sessions']
    assert first['sessionId'] not in json.dumps(invoke('status'))
    handoff = invoke('handoff')
    assert handoff['handoffs'] == ['']
    b = invoke('--batch', a['batch'], '--receipt', handoff['receipt'], 'emergency', 'task1')
    check(b, 2)
    assert b['parent']['batch'] == a['batch'] and invoke('--batch', a['batch'], 'handoff') == handoff
    second, = invoke('sessions')['sessions']
    assert first['sessionId'] == second['sessionId'] and second['batch'] == b['batch']
    assert len(created) == 1
    expires = b['tasks'][0]['sealedAt'] + r.TTL
    with patch.object(r, 'now_ms', return_value=expires-1):
        assert invoke('prune') == dict(waiting=1, released=0, failed=0)
    with patch.object(r, 'now_ms', return_value=expires):
        assert invoke('prune') == dict(waiting=0, released=1, failed=0)
    assert not created and invoke('sessions')['sessions'] == [second]
    assert invoke('--batch', a['batch'], 'handoff') == handoff
    print('one container, one session, two turns, time advanced 6h, released container, preserved ID and audit')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp, patch.object(p, 'command', offline), \
            patch.object(p, 'worker_config', return_value=config.encode()), patch.dict(os.environ, PIRTEN_API_KEY='fixture'):
        try:
            test(Path(tmp), sys.argv[1])
        finally:
            for cid in created:
                original(['docker', 'rm', cid])
