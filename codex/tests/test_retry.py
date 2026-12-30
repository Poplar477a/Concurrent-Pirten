"""Exercise the native worker and its actual JSONL meter with a local CLI."""
from contextlib import chdir, redirect_stdout
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

SCRIPTS = Path(__file__).resolve().parents[1]/'plugins/pirten/scripts'
sys.path.insert(0, str(SCRIPTS))
import pirten
import worker


# Record launches in the child so a failed spawn or a progress update cannot
# masquerade as an execution. Only the resumed ledger can prove a tool ran.
CLI = r"""
import json, os, sys
from pathlib import Path
if sys.argv[1:] == ['--version']:
    print('codex-cli 1.0')
    sys.exit(0)
home = Path(os.environ['CODEX_HOME'])
plan = json.loads((home/'plan').read_text())
sid = plan['sid']
args = sys.argv[1:]
prompt = sys.stdin.read()
log = home/'launches'
index = len(log.read_text().splitlines()) if log.exists() else 0
with log.open('a') as out:
    print(json.dumps([args, prompt]), file=out)
step = plan['steps'][index]
if step.get('no_session'):
    print('ERROR:', step['error'], 'REDACTED', file=sys.stderr)
    sys.exit(17)
ledger = home/'sessions'/('rollout-'+sid+'.jsonl')
completed = set()
if args[-3:] == ['resume', sid, '-']:
    for line in ledger.read_text().splitlines():
        item = json.loads(line)['payload']
        if item.get('type') == 'function_call_output':
            completed.add(item['call_id'])
with ledger.open('a') as out:
    def emit(kind, **payload):
        print(json.dumps(dict(type=kind, payload=payload)), file=out)
    if 'resume' not in args:
        emit('session_meta', id=sid, cwd=os.getcwd())
    emit('event_msg', type='task_started')
    for _ in range(step.get('calls', 1)):
        emit('token_usage_record', usage=dict(input_tokens=step.get('tokens', 100)))
    if plan['steps'][0].get('tool') and 'done' not in completed:
        emit('response_item', type='function_call', call_id='done')
        with Path('result.txt').open('a') as result:
            print('once', file=result)
        emit('response_item', type='function_call_output', call_id='done', output='REDACTED')
    if step.get('pending'):
        emit('response_item', type='function_call', call_id='pending')
    emit('event_msg', type='task_complete', error=step.get('terminal'))
    if step.get('partial'):
        out.write('{"type":"response_item"')
if step.get('rules'):
    (home/'AGENTS.md').write_text('changed')
if step.get('remove_cli'):
    Path(sys.argv[0]).unlink()
if step.get('error'):
    print('ERROR:', step['error'], 'REDACTED', file=sys.stderr)
    sys.exit(17)
Path('HANDOFF-task2.md').write_text(''.join('## %d. test\nchecked\n'%i for i in range(1,6)))
"""


@unittest.skipUnless(os.name == 'posix', 'executable Python fixture')
class WorkerRetry(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root/'home'
        (self.home/'sessions').mkdir(parents=True)
        (self.root/'repo').mkdir()
        (self.root/'repo/seed.txt').write_text('baseline\n')
        self.enterContext(chdir(self.root))
        self.enterContext(patch.dict(os.environ, dict(
            PATH=str(self.root)+os.pathsep+os.defpath, HOME=str(self.home),
            TMPDIR=str(self.root), GIT_CONFIG_NOSYSTEM='1'), clear=True))
        cli = self.root/'codex'
        cli.write_text('#!'+sys.executable+'\n'+CLI)
        cli.chmod(0o700)
        self.sid = str(uuid.uuid4())
        task = dict(slot='task2', files=['result.txt'], smoke=False, prompt='original task',
                    sandbox='workspace-write', effort='ultra')
        (self.root/'task.json').write_text(json.dumps(task))
        (self.root/'budget.py').write_bytes((SCRIPTS/'budget.py').read_bytes())
        for name in ('check_calls.py', 'home/config.toml', 'home/AGENTS.md',
                     'home/skills/session-handoff/SKILL.md'):
            path = self.root/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('fixture')

        self.now = 1000
        self.starts = []
        self.before = []
        popen = subprocess.Popen

        def launch(args, **kwargs):
            if args[1] == 'exec':
                self.before.append(self.policy.snapshot())
            proc = popen(args, **kwargs)
            if args[1] == 'exec':
                self.child = proc
                self.starts.append(self.now)
            return proc

        def sleep(seconds):
            if self.child.returncode is None:
                self.child.wait(timeout=5)
            else:
                self.now += seconds

        self.enterContext(patch.object(worker.sp, 'Popen', launch))
        self.enterContext(patch.object(worker, 'time', SimpleNamespace(
            time=lambda: self.now, monotonic=lambda: self.now, sleep=sleep)))

    def execute(self, *steps, resume=None):
        log = self.home/'launches'
        log.unlink(missing_ok=True)
        (self.home/'plan').write_text(json.dumps(dict(sid=self.sid, steps=steps)))
        self.policy = worker.RetryPolicy()
        with patch.object(worker, 'RetryPolicy', return_value=self.policy), redirect_stdout(io.StringIO()) as output:
            result = worker.process(self.root, resume)
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        sessions = [row for row in events if 'sessionId' in row]
        if steps[0].get('no_session'):
            self.assertEqual(sessions,[])
        else:
            self.session, = sessions
            self.assertEqual(self.session['sessionId'], self.sid)
        meters = [pirten.safe_meter(row) for row in events if 'stage' in row]
        self.waiting = [m for m in meters if m['retry']['state'] == 'waiting']
        self.assertEqual(meters[-1]['retry'], result['retry'])
        self.assertNotIn('REDACTED', json.dumps([events, result]))
        self.launches = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual(len(self.launches), len(steps))
        for index, (args, prompt) in enumerate(self.launches):
            self.assertNotIn('--last', args)
            self.assertEqual(args[args.index('--effort')+1], 'ultra')
            self.assertEqual(args[args.index('--sandbox')+1], 'workspace-write')
            self.assertTrue(prompt.endswith('original task'))
            if index or resume:
                self.assertEqual(args[-3:], ['resume', self.sid, '-'])
                self.assertEqual(args.count('resume'), 1)
                self.assertIn('features.multi_agent=false', args)
                if index:
                    self.assertIn('工具结果', prompt)
                    self.assertIn('避免重复', prompt)
            else:
                self.assertNotIn('resume', args)
        return result

    def test_six_processes_share_one_budget_across_failure_categories(self):
        result = self.execute(
            dict(error='HTTP 500', tokens=9424, tool=True),
            dict(error='HTTP 502'), dict(error='HTTP 503'),
            dict(error='HTTP 504 Retry-After: 13'), dict(error='HTTP 503'),
            dict(error='stream disconnected before completion'))
        self.assertEqual(len(self.launches), 6)
        self.assertEqual([(r['state'], r['attempts']) for r in self.before],
                         [('running', 0)] + [('waiting', n) for n in range(5)])
        self.assertEqual(self.starts, [1000, 1001, 1003, 1007, 1020, 1036])
        self.assertEqual([(m['calls'], m['peak']) for m in self.waiting],
                         [(n, 9424) for n in range(1, 6)])
        self.assertEqual([(r['attempts'], r['error'], r['status'], r['nextRetryAt'])
                          for r in (m['retry'] for m in self.waiting)], [
            (0, 'HTTP_500', 500, 1001000), (1, 'HTTP_502', 502, 1003000),
            (2, 'HTTP_503', 503, 1007000), (3, 'HTTP_504', 504, 1020000),
            (4, 'HTTP_503', 503, 1036000)])
        self.assertEqual((result['calls'], result['peak'], result['budget']['callsToStop']), (6, 9424, 80))
        self.assertEqual((self.root/'repo/result.txt').read_text(), 'once\n')
        self.assertEqual(result['error'], 'STREAM_DISCONNECTED')
        self.assertEqual(result['providerFailure'], dict(code='STREAM_DISCONNECTED', status=None,
                                                       source='stderr', retryable=False))
        self.assertEqual(result['retry'], dict(limit=5, attempts=5, state='exhausted',
                                               error='STREAM_DISCONNECTED', status=None, nextRetryAt=0))

    def test_zero_usage_rejections_stop_without_inventing_calls(self):
        failure = dict(calls=0, error='unknown CLI error',
                       terminal=dict(status=400, message='credential_filter REDACTED'))
        result = self.execute(failure)
        self.assertEqual((result['calls'], result['peak']), (0, 0))
        self.assertFalse(result['budget']['usageHealthy'])
        self.assertEqual((result['retry']['state'], result['retry']['attempts']), ('stopped', 0))
        self.assertEqual(result['providerFailure'], dict(code='UPSTREAM_CREDENTIAL_REJECTED',
                                                       status=400, source='task_complete', retryable=False))
        self.assertEqual(result['error'], 'UPSTREAM_CREDENTIAL_REJECTED')
        self.assertFalse(pirten.valid_failure(dict(result['providerFailure'], message='REDACTED')))

    def test_failed_spawn_does_not_charge_a_second_retry(self):
        result = self.execute(dict(error='HTTP 502'), dict(error='HTTP 503', remove_cli=True))
        self.assertEqual(result['error'], 'CODEX_START_FAILED')
        self.assertEqual(result['retry']['state'], 'stopped')
        self.assertEqual(result['retry']['attempts'], 1)
        self.assertEqual(len((self.home/'launches').read_text().splitlines()), 2)
        self.assertEqual(len(self.before), 3)
        self.assertEqual(self.policy.snapshot()['attempts'], 1)

    def test_recovery_after_zero_usage_and_transient_failure(self):
        result = self.execute(
            dict(calls=0, error='HTTP 503', terminal=dict(status=502)),
            dict(calls=0, error='HTTP 504'), dict(tokens=812))
        self.assertEqual([(m['calls'], m['retry']['error']) for m in self.waiting],
                         [(0, 'HTTP_502'), (0, 'HTTP_504')])
        self.assertEqual((result['calls'], result['peak']), (1, 812))
        self.assertIsNone(result['error'])
        self.assertIsNone(result['providerFailure'])
        self.assertEqual(result['retry'], dict(limit=5, attempts=2, state='recovered',
                                               error='HTTP_504', status=504, nextRetryAt=0))

    def test_emergency_cannot_use_previous_usage_as_new_progress(self):
        first = self.execute(dict(tool=True, tokens=321))
        self.assertIsNone(first['error'])
        resume = dict(self.session, slot='task2', calls=1, peak=321)
        result = self.execute(dict(calls=0, error='HTTP 503', tool=True), dict(calls=0), resume=resume)
        self.assertEqual((result['error'], result['calls'], result['peak']), ('NO_NEW_USAGE', 1, 321))
        self.assertEqual((result['retry']['state'], result['retry']['attempts']), ('stopped', 1))
        self.assertIsNone(result['providerFailure'])
        self.assertEqual((self.root/'repo/result.txt').read_text(), 'once\n')

    def test_successful_resume_requires_new_usage(self):
        result = self.execute(dict(error='HTTP 500'), dict(calls=0))
        self.assertEqual(result['error'], 'NO_NEW_USAGE')
        self.assertEqual(result['calls'], 1)
        self.assertEqual(result['retry']['state'], 'stopped')

    def test_rate_limit_overrides_transient_terminal_error(self):
        result=self.execute(dict(error='HTTP 502'),dict(error='HTTP 429 Retry-After: 95',terminal=dict(status=503)))
        self.assertEqual((result['error'],result['retryAfter']),('RATE_LIMIT',95))
        self.assertEqual((result['retry']['attempts'],result['retry']['state']),(1,'stopped'))
        self.assertEqual(len(self.waiting),1)

    def test_quota_delay_from_terminal_event_only(self):
        result=self.execute(dict(error='HTTP 503',terminal=dict(status=429,retry_after=120)))
        self.assertEqual((result['error'],result['retryAfter']),('RATE_LIMIT',120))
        self.assertEqual(self.waiting,[])

    def test_rejection_before_session_creation_preserves_reason(self):
        result=self.execute(dict(error='HTTP 400 密钥前置拦截',no_session=True))
        self.assertEqual((result['calls'],result['retry']['attempts'],result['retry']['state']),(0,0,'stopped'))
        self.assertEqual(result['error'],'UPSTREAM_CREDENTIAL_REJECTED')

    def test_auto_review_is_not_replayed(self):
        result=self.execute(dict(error='HTTP 403 codex-auto-review',calls=0))
        self.assertEqual(result['error'],'AUTO_REVIEW_DENIED')
        self.assertEqual((result['retry']['attempts'],self.waiting),(0,[]))

    def test_handoff_stops_before_restart(self):
        result=self.execute(dict(tokens=180000, error='HTTP 503'))
        self.assertEqual((result['budget']['stage'],result['retry']['state']),('handoff','stopped'))

    def test_budget_stop_survives_restart(self):
        result = self.execute(dict(calls=1, error='HTTP 500'), dict(calls=85,error='HTTP 500'))
        self.assertEqual((result['calls'], result['error']), (86, 'BUDGET_STOP'))
        self.assertEqual((result['retry']['attempts'], result['retry']['state']), (1, 'stopped'))

    def test_rules_change_prevents_retry(self):
        result = self.execute(dict(rules=True, error='HTTP 500'))
        self.assertEqual((result['retry']['attempts'], result['error']), (0, 'RULES_CHANGED'))

    def test_partial_tool_group_prevents_retry(self):
        result = self.execute(dict(tool=True, pending=True, error='unknown CLI error'))
        self.assertEqual(result['error'], 'TOOL_RESULT_PENDING')
        self.assertEqual((result['budget']['pendingTools'], result['retry']['attempts']), (1, 0))

    def test_incomplete_ledger_prevents_retry(self):
        result = self.execute(dict(partial=True, error='unknown CLI error'))
        self.assertEqual((result['retry']['attempts'], result['error']), (0, 'TELEMETRY_UNAVAILABLE'))

    def test_safe_meter_rejects_untrusted_retry_details(self):
        result = self.execute(dict(error='HTTP 502'), dict())
        self.assertIsNone(result['error'])
        self.assertIsNone(result['providerFailure'])
        self.assertEqual((result['retry']['state'], result['retry']['status']), ('recovered', 502))
        row = dict(result['budget'], retry=result['retry'], message='REDACTED')
        self.assertNotIn('message', pirten.safe_meter(row))
        self.assertEqual(pirten.safe_meter(row)['retry']['error'], 'HTTP_502')
        for delta in (dict(message='REDACTED'), dict(error='HTTP 502 REDACTED'),
                      dict(attempts=True), dict(attempts=6), dict(status=600)):
            with self.subTest(delta=delta), self.assertRaisesRegex(ValueError, 'BAD_RETRY'):
                pirten.safe_meter(dict(row, retry={**result['retry'], **delta}))


if __name__ == '__main__':
    unittest.main()
