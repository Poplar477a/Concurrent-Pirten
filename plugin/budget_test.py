import unittest,sys,json,tempfile,subprocess
from contextlib import chdir, redirect_stderr, redirect_stdout
import io
import os
from pathlib import Path
import signal
from types import SimpleNamespace
from unittest.mock import patch
import uuid

import budget
from provider_error import RetryPolicy, read_retry, valid_retry, classify_stderr, select_failure
from budget import Meter,counter_meter,allowed,phase,run,hooks

class Budget(unittest.TestCase):
    def test_error_categories(self):
        from probe import classify_error
        for line,expected in [
            (b'ERROR: stream disconnected before completion: decoding response body',dict(streamFailure='DECODE')),
            (b'ERROR: stream disconnected before completion: error sending request',dict(streamFailure='SEND')),
            (b'ERROR: stream disconnected before completion',dict(streamFailure='DISCONNECTED')),
            (b'ERROR: unexpected status code: 524',dict(providerDenied=524)),
            (b'ERROR: HTTP/1.1 503',dict(providerDenied=503)),
            (b'ERROR: unexpected status 429 retry-after: 30',dict(providerDenied=429,retryAfter=30)),
            (b'ERROR: 401 access denied',dict(providerDenied=401)),
            (b'ERROR: status 403',dict(providerDenied=403)),
            (b'ERROR: failed at line 429',{}),(b'tool: error sending request',{})]:
            row={}
            classify_error(line,row)
            failure=row.pop("providerFailure",None)
            self.assertEqual(row,expected)
            if expected:self.assertIsNotNone(failure)
    def test_probe_session_metadata(self):
        from probe import session_id
        with tempfile.TemporaryDirectory() as tmp:
            work=Path(tmp).resolve()
            sid='00000000-1111-2222-3333-444444444444'
            path=work/('rollout-2026-12-29T00-00-00-'+sid+'.jsonl')
            entry=dict(type='session_meta',payload=dict(id=sid,cwd=str(work)))
            path.write_text(json.dumps(entry)+'\n')
            self.assertEqual(session_id(path,work),sid)
            self.assertIsNone(session_id(path,work/'other'))
            path.write_text(json.dumps(entry))
            self.assertIsNone(session_id(path,work))
            entry['payload']['id']=sid[::-1]
            path.write_text(json.dumps(entry)+'\n')
            self.assertIsNone(session_id(path,work))

    def test_probe_receipt(self):
        from probe import apply_budget
        valid=dict(stage='handoff',calls=68,peak=11111,usageHealthy=True,pendingTools=0,unmatchedTools=0)
        for delta in ({},{'stage':'wrong'},{'calls':67},{'peak':10},{'pendingTools':None},{'usageHealthy':False}):
            row=dict(calls=68,peakInput=11111)
            apply_budget(row,{**valid,**delta},True)
            self.assertEqual(row['usageHealthy'],not delta)
            if not delta:self.assertEqual(row['governor'],'handoff')

    def test_thresholds(self):
        for n,p,label,previous in [(52,140000,'warn','normal'),(60,160000,'finish','warn'),
                (68,180000,'handoff','finish'),(75,210000,'commit','handoff'),(86,225000,'stop','commit')]:
            self.assertEqual(phase(n-1,p-1),previous)
            self.assertEqual(phase(1,p),label)
            self.assertEqual(phase(n,1),label)
    def test_health(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            m=Meter(home)
            self.assertEqual(m.poll(final=True),'invalid')
            m.last_progress-=181
            self.assertEqual(m.poll(),'invalid')
            (home/'sessions').mkdir()
            f=home/'sessions/only.jsonl'
            f.write_text(json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=240))))+'\n')
            self.assertEqual(m.poll(),'normal')
            m.last_progress-=181
            self.assertEqual(m.poll(),'invalid')
            with f.open('a') as out:out.write('{"type":"token_usage_record"')
            self.assertEqual(m.poll(final=True),'invalid')
    def test_ultra_silence_requires_valid_samples_and_has_finite_deadlines(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as d,patch('budget.time.monotonic',return_value=0) as clock:
            home=Path(d).resolve()
            m=Meter(home,effort='ultra')
            clock.return_value=180
            self.assertEqual((m.poll(),m.timeout),('invalid','PROGRESS_TIMEOUT'))
            trace=home/'sessions/only.jsonl'
            trace.parent.mkdir()
            line=json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=9424))))+'\n'
            trace.write_text(line*3)
            self.assertEqual(m.poll(),'normal')
            for seconds in (180,216,359):
                clock.return_value=180+seconds
                self.assertEqual((m.poll(),m.calls,m.timeout),('normal',3,None))
            clock.return_value=540
            self.assertEqual((m.poll(),m.timeout),('invalid','PROGRESS_TIMEOUT'))
            m.record(dict(type='response_item',payload=dict(type='function_call',call_id='a')))
            self.assertEqual(m.poll(),'normal')
            clock.return_value=780
            self.assertEqual((m.poll(),m.timeout),('invalid','USAGE_TIMEOUT'))
            trace.write_text('')
            self.assertEqual((m.poll(),m.timeout),('invalid',None))
    def test_pairs_and_trend(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            m=Meter(home)
            for value in (95000,105000,115000,125000,130000,139000):
                m.record(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=value))))
            self.assertTrue(m.early)
            def item(typ,key):
                m.record(dict(type='response_item',payload=dict(type=typ,call_id=key)))
            item('function_call','a')
            item('custom_tool_call','b')
            item('custom_tool_call_output','b')
            self.assertEqual(len(m.pending),1)
            self.assertEqual(m.poll(final=True),'invalid')
            item('function_call_output','a')
            self.assertFalse(m.pending)
            item('custom_tool_call_output','a')
            self.assertEqual(m.poll(),'invalid')
    def test_no_more_exploration(self):
        for stage in ('finish','handoff','commit','stop'):
            for cmd in ['cat src/lib.rs','git status && cat README.md','git diff','git log','git status | head','git add file && git diff; cat src']:
                self.assertFalse(allowed(stage,'Bash',{'command':cmd}))
            self.assertFalse(allowed(stage,'unknown',{}))
            self.assertEqual(allowed(stage,'Bash',{'command':'git add -- src/lib.rs && git commit -m "feat: lib"'}),stage!='stop')
            self.assertEqual(allowed(stage,'apply_patch',{}),stage in ('finish','handoff'))
    def test_closeout(self):
        self.assertTrue(allowed('finish','Bash',dict(command='rustc --edition=2021 --test src/test.rs -o "$TMPDIR/suite" && "$TMPDIR/suite"')))
        self.assertFalse(allowed('handoff','Bash',dict(command='rustc --test src/test.rs')))
    def test_meter(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            m=Meter(home)
            self.assertEqual(m.read(),'normal')
            trace=home/'sessions/a.jsonl'
            trace.parent.mkdir()
            def usage(n):
                return json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=n))))+'\n'
            trace.write_text(usage(167001)+usage(180001)[:-1])
            self.assertEqual(m.read(),'finish')
            with trace.open('a') as f:f.write('\n'+usage(120001))
            self.assertEqual(m.read(),'handoff')
            self.assertEqual(m.calls,3)
            self.assertEqual(m.read(),'handoff')
            self.assertEqual(m.calls,3)
            trace.write_text('')
            self.assertRaises(ValueError,m.read)
    @unittest.skipUnless(sys.platform=='linux','Linux process supervisor')
    def test_watchdog(self):
        with tempfile.TemporaryDirectory() as d, chdir(d):
            home=Path(d).resolve()
            (home/'sessions').mkdir()
            (home/'sessions/only.jsonl').write_text(json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=225001))))+'\n')
            (home/'hooks.json').write_text(hooks(home))
            exe=home/'codex'
            exe.write_text('#!'+sys.executable+'\nimport signal\nsignal.alarm(5)\nsignal.pause()\n')
            self.enterContext(patch.object(sys,'stdin',io.BytesIO()))
            exe.chmod(0o700)
            with patch.dict(os.environ, {'PATH':str(home)}, clear=True):
                self.assertEqual(run(home,home,['codex','exec']),78)
                self.assertEqual(json.loads((home/'budget.json').read_text())['stage'],'stop')
                (home/'hooks.json').write_text('{}')
                self.assertEqual(run(home,home,['codex','exec']),44)
    def test_display_counter_reads_only_new_complete_records(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            trace=home/'sessions/only.jsonl'
            trace.parent.mkdir()
            consumed=0
            original=Path.open
            class Reader:
                def __init__(self,stream):self.stream=stream
                def __enter__(self):self.stream.__enter__();return self
                def __exit__(self,*args):return self.stream.__exit__(*args)
                def __getattr__(self,name):return getattr(self.stream,name)
                def readline(self,*args):
                    nonlocal consumed
                    data=self.stream.readline(*args)
                    consumed+=len(data)
                    return data
            def opened(path,*args,**kwargs):
                stream=original(path,*args,**kwargs)
                return Reader(stream) if path==trace and args==('rb',) else stream
            line=json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=100))))+'\n'
            with patch.object(Path,'open',opened):
                for i in range(48):
                    with trace.open('a') as stream:stream.write(line)
                    meter=counter_meter(home)
                    self.assertEqual(meter.poll(final=True),'normal')
                    self.assertEqual(meter.calls,i+1)
            self.assertEqual(consumed,trace.stat().st_size)
            self.assertEqual(Meter(home).poll(final=True),'normal')
            self.assertEqual(Meter(home).read(),'normal')
            cache=home/'.pirten-counter.json'
            if sys.platform!='win32':self.assertEqual(cache.stat().st_mode&0o777,0o600)
            cache.write_text('{broken')
            self.assertEqual(counter_meter(home).calls,48)
            trace.write_text(line)
            self.assertEqual(counter_meter(home).calls,1)

    def test_counter_partial_tail_and_authoritative_meter_ignore_cache(self):
        with tempfile.TemporaryDirectory() as d:
            home=Path(d).resolve()
            trace=home/'sessions/only.jsonl'
            trace.parent.mkdir()
            line=json.dumps(dict(type='token_usage_record',payload=dict(usage=dict(input_tokens=120))))
            trace.write_text(line+'\n'+line)
            self.assertEqual(counter_meter(home).calls,1)
            with trace.open('a') as stream:stream.write('\n')
            self.assertEqual(counter_meter(home).calls,2)
            cache=home/'.pirten-counter.json'
            cache.write_text(json.dumps(dict(calls=999999)))
            fresh=Meter(home)
            self.assertEqual(fresh.poll(final=True),'normal')
            self.assertEqual(fresh.calls,2)
            self.assertEqual(counter_meter(home).calls,2)


class RetryState(unittest.TestCase):
    def test_32_concurrent_policies_keep_independent_attempts(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        gate=Barrier(32)
        def observe(index):
            policy=RetryPolicy()
            gate.wait(timeout=10)
            for _ in range(index%6):
                self.assertTrue(policy.failure('HTTP_503',503))
                policy.started()
            return policy.snapshot()['attempts']
        with ThreadPoolExecutor(max_workers=32) as pool:
            self.assertEqual(list(pool.map(observe,range(32))),[n%6 for n in range(32)])

    def test_refusals_override_transient_failures_and_never_schedule(self):
        temporary=classify_stderr(b'ERROR: HTTP 503')
        for message,code in [
            ('400 密钥前置拦截','UPSTREAM_CREDENTIAL_REJECTED'), ('HTTP 400','HTTP_400'),
            ('HTTP 401','AUTH_DENIED'), ('HTTP 403','AUTH_DENIED'),
            ('403 Codex 自动审批','AUTO_REVIEW_DENIED'), ('HTTP 403 codex-auto-review','AUTO_REVIEW_DENIED'),
            ('HTTP 429','RATE_LIMIT'), ('待核实','REVIEW_REQUIRED'), ('暂挂','REVIEW_REQUIRED'),
            ('达到会话上限','SESSION_LIMIT'), ('推理密文缺失','HISTORY_INVALID'),
            ('模型不一致','MODEL_MISMATCH'), ('certificate error','NETWORK_TLS')]:
            with self.subTest(code=code):
                row=classify_stderr(('ERROR: '+message+'\nERROR: stream disconnected before completion').encode())
                self.assertEqual(row['code'],code)
                self.assertEqual(select_failure(temporary,row),row)
                self.assertEqual(select_failure(row,temporary),row)
                policy=RetryPolicy()
                self.assertFalse(policy.failure(code,row['status'],300))
                self.assertEqual(policy.snapshot(),dict(state='stopped',attempts=0,limit=5,
                    error=code,status=row['status'],nextRetryAt=0))
                self.assertTrue(valid_retry(policy.snapshot()))
                with self.assertRaisesRegex(ValueError,'RETRY_STATE'):policy.started()
        policy=RetryPolicy()
        self.assertFalse(policy.failure('HTTP 500 REDACTED',600))
        self.assertEqual(policy.row['error'],'CODEX_EXIT_UNKNOWN')
        self.assertFalse(RetryPolicy().failure('STREAM_SEND',429))
        self.assertTrue(RetryPolicy().failure('HTTP_408',408))

    def test_only_a_waiting_retry_may_start(self):
        policy = RetryPolicy()
        with self.assertRaisesRegex(ValueError, 'RETRY_STATE'):
            policy.started()
        with patch('time.time', return_value=1000):
            for attempt in range(5):
                self.assertTrue(policy.failure('HTTP_503', 503, retry_after=0))
                waiting = policy.snapshot()
                self.assertEqual(waiting, dict(state='waiting', attempts=attempt, limit=5,
                    error='HTTP_503', status=503, nextRetryAt=1000000+1000*2**attempt))
                policy.started()
                self.assertEqual(policy.snapshot(), dict(waiting, state='retrying',
                                                         attempts=attempt+1, nextRetryAt=0))
                with self.assertRaisesRegex(ValueError, 'RETRY_STATE'):
                    policy.started()
        self.assertFalse(policy.failure('HTTP_503', 503, retry_after=100))
        policy.finish(False)
        self.assertEqual(policy.snapshot(), dict(limit=5, attempts=5, state='exhausted',
                                                 error='HTTP_503', status=503, nextRetryAt=0))
        with self.assertRaisesRegex(ValueError, 'RETRY_STATE'):
            policy.started()
        self.assertTrue(valid_retry(policy.snapshot()))
        self.assertFalse(valid_retry(dict(policy.snapshot(), message='REDACTED')))


# No real CLI on the child's search path. Each process consumes one scripted
# turn and records its own invocation independently of the supervisor receipts.
CLI = r"""
import json, os, sys
from pathlib import Path
home = Path(os.environ['CODEX_HOME'])
plan = json.loads((home/'plan').read_text())
log = home/'launches'
n = len(log.read_text().splitlines()) if log.exists() else 0
with log.open('a') as out:
    print(json.dumps([sys.argv[1:], sys.stdin.read()]), file=out)
if n >= len(plan['steps']):
    sys.exit(0)  # The extra launch is already recorded.
step = plan['steps'][n]
sid = plan['sid']
if step.get('no_session'):
    print('ERROR:', step['error'], 'REDACTED', file=sys.stderr)
    sys.exit(17)
ledger = home/'sessions'/('rollout-'+sid+'.jsonl')
with ledger.open('a') as out:
    if not out.tell():
        meta = dict(id=sid, cwd=step.get('cwd', os.getcwd()))
        print(json.dumps(dict(type='session_meta', payload=meta)), file=out)
    for tokens in step.get('usage', [100]):
        print(json.dumps(dict(type='token_usage_record', payload=dict(usage=dict(input_tokens=tokens)))), file=out)
    for kind, key in step.get('tools', []):
        print(json.dumps(dict(type='response_item', payload=dict(type=kind, call_id=key))), file=out)
if step.get('change_rules'):
    (home/'hooks.json').write_text('{}')
if step.get('error'):
    print('ERROR:', step['error'], 'REDACTED', file=sys.stderr)
    sys.exit(17)
"""


@unittest.skipUnless(sys.platform == 'linux', 'Linux process supervisor')
class SupervisorRetry(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root/'root/.codex-wt/k-task2'
        self.tmp = self.root/'tmp/wt-k-task2'
        work = self.root/'workspace-wt/k/task2'
        for directory in (self.home/'sessions', self.tmp, work):
            directory.mkdir(parents=True)
        self.enterContext(chdir(work))
        self.enterContext(patch.dict(os.environ, dict(PATH=str(self.root), CODEX_HOME=str(self.home),
                                                     TMPDIR=str(self.tmp)), clear=True))
        self.enterContext(patch.object(sys, 'stdin', io.BytesIO(b'original task')))
        (self.home/'hooks.json').write_text(hooks(self.tmp))
        (self.home/'skills/session-handoff').mkdir(parents=True)
        for name in ('config.toml','AGENTS.md','skills/session-handoff/SKILL.md'):
            (self.home/name).write_text('fixture')
        for name in ('assignment.txt','content_safety.py'):
            (self.tmp/name).write_text('fixture')
        cli = self.root/'codex'
        cli.write_text('#!'+sys.executable+'\n'+CLI)
        cli.chmod(0o700)
        self.sid = str(uuid.uuid4())
        self.command = ['codex', 'exec', '--no-subagents', '--trust', '--effort', 'high',
                        '-o', 'last_message', '-']
        self.now = 1000
        self.before = []
        self.starts = []
        self.fail_launch = self.cancel_at = None
        popen = subprocess.Popen

        def launch(args, **kwargs):
            self.before.append(read_retry(self.tmp/'retry.json'))
            if len(self.before) == self.fail_launch:
                (self.root/'codex').unlink()
            self.child = popen(args, **kwargs)
            self.starts.append(self.now)
            return self.child

        def sleep(seconds):
            if self.child.returncode is None:
                self.child.wait(timeout=5)
            else:
                self.now += seconds
                if self.cancel_at == self.now:
                    signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)

        # run() compiles its own copy of provider_error, which imports time
        # independently. Keep subprocess.wait() on the real monotonic clock.
        self.enterContext(patch.object(budget.sp, 'Popen', launch))
        self.enterContext(patch('time.time', lambda: self.now))
        self.enterContext(patch.object(budget, 'time', SimpleNamespace(
            time=lambda: self.now, monotonic=lambda: self.now, sleep=sleep)))

    def supervise(self, *steps):
        (self.home/'plan').write_text(json.dumps(dict(sid=self.sid, steps=steps)))
        previous = signal.getsignal(signal.SIGTERM)
        with (self.tmp/'agent.err').open('w') as err, redirect_stderr(err):
            code = run(self.home, self.tmp, self.command)
        self.assertIs(signal.getsignal(signal.SIGTERM), previous)
        self.retry = read_retry(self.tmp/'retry.json')
        self.receipt = json.loads((self.tmp/'budget.json').read_text())
        self.assertNotIn('REDACTED', json.dumps([self.retry, self.receipt]))
        launches = self.home/'launches'
        self.launches = [json.loads(line) for line in launches.read_text().splitlines()] if launches.exists() else []
        self.assertEqual(len(self.starts), len(steps))
        self.assertEqual(len(self.launches), len(steps))
        self.assertEqual(self.retry['attempts'], max(0, len(self.launches)-1))
        for n, (args, prompt) in enumerate(self.launches):
            self.assertNotIn('--last', args)
            self.assertEqual(args[args.index('-o')+1], 'last_message')
            self.assertEqual(args[args.index('--effort')+1], 'high')
            if n or 'resume' in self.command:
                self.assertEqual(args.count('resume'), 1)
                self.assertEqual(args.count(self.sid), 1)
                self.assertEqual(args[-2:], [self.sid, '-'])
            else:
                self.assertNotIn('resume', args)
            if n:
                self.assertIn('features.multi_agent=false', args)
                self.assertNotIn('--no-subagents', args)
                self.assertIn('工具结果', prompt)
                self.assertIn('避免重复', prompt)
            self.assertEqual(prompt.count('original task'), 1)
        return code

    def probe(self):
        import probe
        argv = ['probe.py', 'project', 'main', 'k', 'base', 'task2', '--handoff']
        with patch.object(probe, 'Path', lambda path: self.root/path.lstrip('/')), \
             patch.object(probe, 'git', return_value=''), patch.object(sys, 'argv', argv), \
             redirect_stdout(io.StringIO()) as output:
            probe.main()
        row = json.loads(output.getvalue())['slots']['task2']
        self.assertNotIn('REDACTED', json.dumps(row))
        self.assertEqual(row['retry'], self.retry)
        return row

    def test_six_real_executions_and_one_retry_limit(self):
        code = self.supervise(dict(error='HTTP 500', usage=[]), dict(error='HTTP 502', usage=[9424]),
                              dict(error='HTTP 503'), dict(error='HTTP 504 Retry-After: 12'),
                              dict(error='stream disconnected before completion'), dict(error='HTTP 503'))
        self.assertEqual(code, 17)
        self.assertEqual(len(self.launches), 6)
        self.assertEqual(self.starts, [1000, 1001, 1003, 1007, 1019, 1035])
        self.assertIsNone(self.before[0])
        self.assertEqual([(r['state'], r['attempts'], r['error']) for r in self.before[1:]], [
            ('waiting', 0, 'HTTP_500'), ('waiting', 1, 'HTTP_502'), ('waiting', 2, 'HTTP_503'),
            ('waiting', 3, 'HTTP_504'), ('waiting', 4, 'STREAM_DISCONNECTED')])
        self.assertEqual((self.receipt['calls'], self.receipt['peak']), (5, 9424))
        self.assertEqual(self.retry, dict(state='exhausted', attempts=5, limit=5, error='HTTP_503',
                                          status=503, nextRetryAt=0))

    def test_stopped_probe_projects_only_the_safe_provider_fields(self):
        failure = dict(error='HTTP 400 credential_filter', usage=[])
        self.assertEqual(self.supervise(failure), 17)
        row = self.probe()
        self.assertEqual(row['sessionId'], self.sid)
        self.assertEqual(row['providerFailure'], dict(code='UPSTREAM_CREDENTIAL_REJECTED',
                                                    status=400, source='stderr', retryable=False))
        self.assertEqual((self.receipt['calls'], self.retry['state']), (0, 'stopped'))

    def test_emergency_sixth_execution_recovers_with_existing_usage_and_one_id(self):
        self.command = ['codex', 'exec', '--effort', 'high', 'resume', '-o', 'last_message', self.sid, '-']
        ledger = self.home/'sessions'/('rollout-'+self.sid+'.jsonl')
        meta = dict(type='session_meta', payload=dict(id=self.sid, cwd=str(Path.cwd())))
        usage = dict(type='token_usage_record', payload=dict(usage=dict(input_tokens=8000)))
        ledger.write_text(json.dumps(meta)+'\n'+json.dumps(usage)+'\n')
        failures = [dict(error='HTTP 502', usage=[])]*4
        code = self.supervise(dict(error='HTTP 502', usage=[7000]), *failures, dict(usage=[200]))
        self.assertEqual(code, 0)
        self.assertEqual((self.receipt['calls'], self.receipt['peak'], self.receipt['lastInput']), (3, 8000, 200))
        self.assertEqual(self.retry, dict(state='recovered', attempts=5, limit=5, error='HTTP_502',
                                          status=502, nextRetryAt=0))

    def test_success_clears_current_provider_error_in_probe(self):
        self.assertEqual(self.supervise(dict(error='HTTP 503 Retry-After: 3', usage=[]), dict()), 0)
        self.assertEqual(self.retry, dict(state='recovered', attempts=1, limit=5, error='HTTP_503',
                                          status=503, nextRetryAt=0))
        row = self.probe()
        self.assertEqual(row['sessionId'], self.sid)
        self.assertFalse({'providerFailure', 'providerDenied', 'retryAfter', 'streamFailure'} & row.keys())

    def test_rate_limit_stops_instead_of_consuming_remaining_attempts(self):
        self.assertEqual(self.supervise(dict(error='HTTP 500'),dict(error='HTTP 429 Retry-After: 123')),17)
        row=self.probe()
        self.assertEqual(row['providerFailure']['code'],'RATE_LIMIT')
        self.assertEqual(row['retryAfter'],123)
        self.assertEqual((self.retry['state'],self.retry['nextRetryAt']),('stopped',0))

    def test_rejection_before_session_creation_preserves_reason(self):
        self.assertEqual(self.supervise(dict(error='HTTP 400 密钥前置拦截',no_session=True)),17)
        row=self.probe()
        self.assertEqual((row['sessions'],self.receipt['calls'],self.retry['state']),(0,0,'stopped'))
        self.assertEqual(row['providerFailure']['code'],'UPSTREAM_CREDENTIAL_REJECTED')

    def test_rate_limit_does_not_inherit_a_previous_delay(self):
        self.assertEqual(self.supervise(dict(error='HTTP 503 Retry-After: 10'),dict(error='HTTP 429')),17)
        self.assertNotIn('retryAfter',self.probe())

    def test_auto_review_stops_immediately(self):
        self.assertEqual(self.supervise(dict(error='HTTP 403 codex-auto-review')),17)
        self.assertEqual(self.probe()['providerFailure']['code'],'AUTO_REVIEW_DENIED')

    def test_handoff_never_starts_another_process(self):
        self.assertEqual(self.supervise(dict(error='HTTP 503',usage=[100]*68)),17)
        self.assertEqual((self.receipt['stage'],self.retry['state']),('handoff','stopped'))

    def test_successful_resume_requires_new_usage(self):
        self.assertEqual(self.supervise(dict(error='HTTP 500'),dict(usage=[])),79)
        self.assertEqual(self.retry['state'],'stopped')
        self.assertEqual(self.retry['error'],'NO_NEW_USAGE')
        self.assertEqual(self.receipt['calls'],1)
        self.assertFalse(self.receipt['usageHealthy'])

    def test_wrong_session_directory_never_falls_back_to_last(self):
        self.assertEqual(self.supervise(dict(error='HTTP 500', cwd='other')), 17)
        self.assertEqual(self.retry['state'], 'stopped')

    def test_budget_stop_overrides_retryable_failure(self):
        self.assertNotEqual(self.supervise(dict(error='HTTP 500', usage=[225000])), 0)
        self.assertEqual(self.receipt['stage'], 'stop')
        self.assertEqual(self.retry['state'], 'stopped')

    def test_no_usage_cannot_look_successful(self):
        self.assertEqual(self.supervise(dict(usage=[])), 79)
        self.assertEqual(self.retry['state'], 'stopped')
        self.assertFalse(self.receipt['usageHealthy'])

    def test_initial_spawn_failure(self):
        self.fail_launch = 1
        self.assertEqual(self.supervise(), 79)
        self.assertEqual(self.before, [None])
        self.assertEqual(self.retry['state'], 'stopped')

    def test_failed_retry_spawn_does_not_charge_attempt(self):
        self.fail_launch = 3
        self.assertEqual(self.supervise(dict(error='HTTP 500'), dict(error='HTTP 502')), 79)
        self.assertEqual(self.before[-1]['attempts'], 1)
        self.assertEqual(self.retry, dict(state='stopped', attempts=1, limit=5, error='HTTP_502',
                                          status=502, nextRetryAt=0))
        self.assertEqual(self.receipt['calls'], 2)

    def test_cancel_during_backoff(self):
        self.cancel_at = 1000.25
        self.assertEqual(self.supervise(dict(error='HTTP 500')), 79)
        self.assertEqual((self.retry['state'], self.retry['nextRetryAt']), ('stopped', 0))

    def test_cancel_at_retry_deadline(self):
        self.cancel_at = 1001
        self.assertEqual(self.supervise(dict(error='HTTP 500')), 79)
        self.assertEqual(self.retry['state'], 'stopped')

    def test_changed_hooks_prevent_restart(self):
        self.assertNotEqual(self.supervise(dict(error='HTTP 500', change_rules=True)), 0)
        self.assertEqual(self.retry['state'], 'stopped')

    def test_unmatched_tool_output_prevents_restart(self):
        self.assertNotEqual(self.supervise(dict(error='HTTP 500', tools=[('function_call_output', 'missing')])), 0)
        self.assertEqual(self.receipt['unmatchedTools'], 1)
        self.assertEqual(self.retry['state'], 'stopped')

    def test_missing_second_tool_result_prevents_restart(self):
        tools = [('function_call', 'a'), ('function_call', 'b'), ('function_call_output', 'a')]
        self.assertNotEqual(self.supervise(dict(error='HTTP 500', tools=tools)), 0)
        self.assertEqual(self.receipt['pendingTools'], 1)
        self.assertEqual(self.retry['state'], 'stopped')


if __name__=='__main__':
    import unittest.mock
    unittest.main()
