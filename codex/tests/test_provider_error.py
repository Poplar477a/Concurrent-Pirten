"""Offline diagnostics for isolated workers. No provider requests or real credentials."""
import concurrent.futures
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'plugins/pirten/scripts'))
import content_safety as content
import provider_error as provider
import worker


def rejection():
    return dict(message=json.dumps(dict(error=dict(code='invalid_request_error',
        message='检测到请求包含疑似真实密钥/私钥/凭据，已拦截未转发'), status=400),
        ensure_ascii=False), codex_error_info='other')


def event(kind, **values):
    return json.dumps(dict(type='event_msg', payload=dict(type=kind, **values)),
                      ensure_ascii=False).encode()+b'\n'


class ProviderError(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        (self.home/'sessions').mkdir()
        self.ledger = self.home/'sessions'/'only.jsonl'

    def test_wrapped_json_policy_error_has_status_and_no_message(self):
        row = provider.message_failure(rejection(), 'task_complete')
        self.assertEqual(row, dict(code='UPSTREAM_CREDENTIAL_REJECTED', status=400,
                                  source='task_complete', retryable=False))
        self.assertTrue(provider.valid_failure(row))
        self.assertNotIn('message', json.dumps(row))

    def test_statuses_and_ansi_stderr(self):
        for number, code in [(400, 'HTTP_400'), (401, 'AUTH_DENIED'),
                             (403, 'AUTH_DENIED'), (429, 'RATE_LIMIT'), (503, 'HTTP_503')]:
            row = provider.classify_stderr(('\x1b[31mERROR: status '+str(number)+'\x1b[0m').encode())
            self.assertEqual((row['code'], row['status']), (code, number))
        self.assertIsNone(provider.classify_stderr(b'tool returned status 429'))
        self.assertEqual(provider.classify_stderr(b'ERROR: status 429\nERROR: status 400')['code'], 'RATE_LIMIT')

    def test_provider_error_preserves_hard_stops_and_explains_zero_new_usage(self):
        failure = provider.message_failure(rejection(), 'task_complete')
        for current in (None, 'NO_NEW_USAGE', 'TELEMETRY_UNAVAILABLE', 'PROGRESS_TIMEOUT'):
            self.assertEqual(worker.execution_error(current, failure, 1), 'UPSTREAM_CREDENTIAL_REJECTED')
        for current in ('BUDGET_STOP', 'RULES_CHANGED', 'WORKER_TIMEOUT'):
            self.assertEqual(worker.execution_error(current, failure, 1), current)
        self.assertEqual(worker.execution_error(None, None, 1), 'CODEX_EXIT_1')

    def test_only_terminal_errors_are_evidence(self):
        self.ledger.write_bytes(json.dumps(dict(type='response_item', payload=dict(
            type='function_call_output', output=rejection()))).encode()+b'\n'+
            event('agent_message', message=rejection()))
        self.assertIsNone(provider.terminal_error(self.home))
        with self.ledger.open('ab') as stream:
            stream.write(event('task_complete', error=rejection()))
        self.assertEqual(provider.terminal_error(self.home)['code'], 'UPSTREAM_CREDENTIAL_REJECTED')

    def test_checkpoint_excludes_old_rejection_and_detects_new_one(self):
        self.ledger.write_bytes(event('task_complete', error=rejection()))
        checkpoint = provider.terminal_checkpoint(self.home)
        self.assertIsNone(provider.terminal_error(self.home, checkpoint))
        with self.ledger.open('ab') as stream:
            stream.write(event('task_started'))
        self.assertIsNone(provider.terminal_error(self.home))
        with self.ledger.open('ab') as stream:
            stream.write(event('task_complete', error=rejection()))
        self.assertEqual(provider.terminal_error(self.home, checkpoint)['status'], 400)

    def test_latest_success_clears_older_error(self):
        self.ledger.write_bytes(event('task_complete', error=rejection())+event('task_complete'))
        self.assertIsNone(provider.terminal_error(self.home))

    def test_partial_malformed_large_tail_and_multiple_sessions(self):
        self.ledger.write_bytes(b'x'*(provider.LIMIT+10)+b'\ninvalid\n'+
                                event('task_complete', error=rejection()))
        self.assertEqual(provider.terminal_error(self.home)['status'], 400)
        self.ledger.write_bytes(event('task_complete', error=rejection()).rstrip(b'\n'))
        self.assertIsNone(provider.terminal_error(self.home))
        self.ledger.write_bytes(event('task_complete', error=rejection()))
        other = self.ledger.with_name('other.jsonl')
        other.write_bytes(self.ledger.read_bytes())
        self.assertIsNone(provider.terminal_error(self.home))

    def test_replaced_or_truncated_ledger_cannot_reuse_checkpoint(self):
        self.ledger.write_bytes(event('task_started')*5)
        checkpoint = provider.terminal_checkpoint(self.home)
        self.ledger.unlink()
        self.ledger.write_bytes(event('task_complete', error=rejection()))
        self.assertIsNone(provider.terminal_error(self.home, checkpoint))

    def test_linked_ledger_is_ignored(self):
        target = self.home/'target'
        target.write_bytes(event('task_complete', error=rejection()))
        os.link(target, self.ledger)
        self.assertIsNone(provider.terminal_error(self.home))
        self.ledger.unlink()
        self.ledger.symlink_to(target)
        self.assertIsNone(provider.terminal_error(self.home))

    def test_untrusted_metadata_cannot_embed_messages(self):
        row = provider.message_failure(rejection(), 'task_complete')
        for delta in (dict(message='private'), dict(code='arbitrary'),
                      dict(status=True), dict(source='tool'), dict(retryable=True)):
            self.assertFalse(provider.valid_failure({**row, **delta}))

    def test_32_isolated_ledgers_keep_errors_separate(self):
        barrier = threading.Barrier(32)
        def inspect(index):
            home = self.home/str(index)
            (home/'sessions').mkdir(parents=True)
            ledger = home/'sessions'/'only.jsonl'
            ledger.write_bytes(event('task_started'))
            checkpoint = provider.terminal_checkpoint(home)
            barrier.wait(timeout=30)
            with ledger.open('ab') as stream:
                stream.write(event('task_complete', error=rejection()))
            return provider.terminal_error(home, checkpoint)
        with concurrent.futures.ThreadPoolExecutor(max_workers=32) as pool:
            rows = list(pool.map(inspect, range(32)))
        self.assertEqual(len(rows), 32)
        self.assertTrue(all(row and row['status']==400 and
                            row['code']=='UPSTREAM_CREDENTIAL_REJECTED' for row in rows))


class ContentSafety(unittest.TestCase):
    def test_tool_hook_blocks_nested_sensitive_results_without_echoing_them(self):
        sample='api_key = "'+'x'*20+'"'
        row=dict(hook_event_name='PostToolUse',tool_response=dict(content=[dict(text=sample)]))
        result=content.tool_result_hook(io.BytesIO(json.dumps(row).encode()))
        self.assertEqual(result['decision'],'block')
        self.assertIn('credential_assignment',result['reason'])
        self.assertNotIn('x'*20,json.dumps(result))

    def test_tool_hook_allows_safe_results_and_ignores_main_session_fields(self):
        row=dict(hook_event_name='PostToolUse',tool_response=dict(output='api_key = "REDACTED"'),
                 transcript_path='not-read',tool_input=dict(unrelated='x'*20))
        self.assertIsNone(content.tool_result_hook(io.BytesIO(json.dumps(row).encode())))

    def test_tool_hook_covers_additional_dsh_audit_families(self):
        for sample,expected in [('password='+'x'*20,'credential_assignment'),
                                ('Authorization: Basic '+'x'*20,'authorization_literal'),
                                ('https://example.invalid/?signature='+'x'*20,'signed_url'),
                                ('eyJ'+'x'*12+'.'+'x'*12+'.'+'x'*12,'jwt')]:
            with self.subTest(expected=expected):
                self.assertIn(expected,content.response_rules(dict(output=sample)))

    def test_tool_hook_fails_closed_on_uncheckable_input(self):
        for data in (b'broken',b'{}',b'x'*4194305,
                     json.dumps(dict(hook_event_name='PreToolUse',tool_response='safe')).encode()):
            result=content.tool_result_hook(io.BytesIO(data))
            self.assertEqual(result['decision'],'block')
            self.assertIn('ISOLATED_CONTENT_REVIEW',result['reason'])

    def test_worker_hook_config_includes_content_guard_without_changing_host_hooks(self):
        import budget
        home=Path('/tmp/isolated-worker')
        for standalone in (True,False):
            hooks=json.loads(budget.hooks(home,standalone))['hooks']
            self.assertIn('PostToolUse',hooks)
            self.assertIn('content_safety.py',hooks['PostToolUse'][0]['hooks'][0]['command'])
            self.assertIn('PreToolUse',hooks)
            self.assertEqual('Stop' in hooks,not standalone)

    def test_all_existing_secret_families_and_short_placeholder(self):
        examples = [(b'sk-'+b'x'*16, 'provider_token'),
                    (b'Bearer '+b'x'*20, 'authorization_literal'),
                    (b'-----BEGIN '+b'RSA PRIVATE KEY-----', 'private_key'),
                    (b'https://'+b'user:fixture@'+b'example.invalid/path', 'url_credentials'),
                    (b'api_key = "'+b'x'*20+b'"', 'credential_assignment')]
        for sample, name in examples:
            with self.subTest(rule=name):
                data = b'normal\n'+sample+b'\n'
                self.assertIsNotNone(content.SECRET.search(data))
                self.assertIn(dict(rule=name, line=2), content.findings(data))
                self.assertNotIn(sample.decode(), json.dumps(content.findings(data)))
                self.assertEqual(bool(content.SECRET.search(data.lower())), bool(content.findings(data.lower())))
        safe = b'api_key = "REDACTED"\npassword = "REDACTED"\n'
        self.assertIsNone(content.SECRET.search(safe))
        self.assertEqual(content.findings(safe), [])

    def test_report_preflight_is_bounded_and_never_echoes_file_contents(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'report.md'
            sample = b'api_key = "'+b'x'*20+b'"\n'
            path.write_bytes(sample*30)
            row = content.inspect_file(path)
            self.assertFalse(row['ok'])
            self.assertEqual(len(row['findings']), 16)
            self.assertNotIn('x'*20, json.dumps(row))
            path.write_bytes(b'api_key = "REDACTED"\n')
            self.assertTrue(content.inspect_file(path)['ok'])
            os.link(path, Path(tmp)/'linked')
            with self.assertRaisesRegex(ValueError, 'UNSAFE_FILE'):
                content.inspect_file(path)

    def test_symlink_and_oversized_files_are_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'report.md'
            path.write_bytes(b'normal')
            link = path.with_name('link')
            link.symlink_to(path)
            with self.assertRaisesRegex(ValueError, 'UNSAFE_FILE'):
                content.inspect_file(link)
            path.write_bytes(b'0'*4194305)
            with self.assertRaisesRegex(ValueError, 'UNSAFE_FILE'):
                content.inspect_file(path)
