from argparse import Namespace
import concurrent.futures
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'plugins/pirten/scripts'))
import pirten as p
import retention as r
import worker


class RetentionTest(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(p, 'HOME', self.home))
        self.ref = dict(repo='a'*64, batch='run-'+'b'*32, slot='task7')
        self.sid = str(uuid.uuid4())
        self.image = 'sha256:'+'c'*64
        self.seal = dict(self.ref, cid='d'*64, created=1, sealedAt=100, image=self.image,
                         sessionId=self.sid, proof='e'*64, base='f'*40)
        self.record = r.seal_path(self.home, self.ref)
        self.obj = dict(Id=self.seal['cid'], Image=self.image, Mounts=[],
                        Config=dict(Labels={r.LABEL: r.label(self.ref)}),
                        HostConfig=dict(Privileged=False, AutoRemove=False, CapDrop=['ALL'],
                                        SecurityOpt=['no-new-privileges'], LogConfig=dict(Type='none'), NetworkMode='bridge'),
                        State=dict(Running=False, Status='exited'))
        self.commands = []
        self.clock = self.enterContext(patch.object(r, 'now_ms', return_value=100))

    def docker(self, args):
        self.commands.append(args)
        if args == ['docker', 'inspect', '--type', 'container', self.seal['cid']]:
            return json.dumps([self.obj]).encode()
        self.assertEqual(args, ['docker', 'rm', self.seal['cid']])
        return b''

    def test_concurrent_slots_and_global_cap(self):
        def save(n):
            ref = dict(self.ref, slot='task'+str(n % 8 + 1), batch='run-'+format(n, '032x'))
            r.remember(self.home, ref, str(uuid.UUID(int=n)), 'docker')
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            list(pool.map(save, range(128)))
        old = r.history(self.home)
        self.assertEqual(len(set(e['sessionId'] for e in old)), 128)
        save(128)
        r.remember(self.home, self.ref, old[1]['sessionId'], 'local')
        rows = r.history(self.home)
        self.assertEqual(len(rows), 128)
        self.assertEqual(rows[0]['sessionId'], old[1]['sessionId'])
        self.assertEqual(rows[0]['mode'], 'local')
        self.assertEqual(rows[1]['sessionId'], str(uuid.UUID(int=128)))
        self.assertNotIn(old[-1], rows)
        if os.name != 'nt':
            self.assertEqual((self.home/'recent-sessions.json').stat().st_mode & 0o777, 0o600)

    def test_invalid_index_never_replaced(self):
        for sid in [None, 'not-an-id', self.sid+'\n']:
            with self.assertRaisesRegex(ValueError, 'SESSION_ID_INVALID'):
                r.remember(self.home, self.ref, sid, 'docker')
        f = self.home/'recent-sessions.json'
        self.assertFalse(f.exists())
        f.write_bytes(b'[{}]')
        with self.assertRaisesRegex(ValueError, 'SESSION_INDEX_INVALID'):
            r.remember(self.home, self.ref, self.sid, 'docker')
        self.assertEqual(f.read_bytes(), b'[{}]')

    def test_only_a_single_matching_session_may_be_indexed(self):
        directory = self.home/'sessions'
        directory.mkdir()
        f = directory/('rollout-2026-12-29T00-00-00-'+self.sid+'.jsonl')
        data = dict(type='session_meta', payload=dict(id=self.sid, cwd=str(self.home)))
        self.assertIsNone(worker.session_identity(self.home, self.home))
        f.write_text(json.dumps(data))
        self.assertIsNone(worker.session_identity(self.home, self.home))
        f.write_text(json.dumps(data)+'\n')
        self.assertEqual(worker.session_identity(self.home, self.home), self.sid)
        with self.assertRaisesRegex(ValueError, 'SESSION_METADATA'):
            worker.session_identity(self.home, directory)
        extra = directory/'other.jsonl'
        extra.write_bytes(f.read_bytes())
        with self.assertRaisesRegex(ValueError, 'SESSION_COUNT'):
            worker.session_identity(self.home, self.home)
        f.unlink()
        with self.assertRaisesRegex(ValueError, 'SESSION_METADATA'):
            worker.session_identity(self.home, self.home)

    def test_missing_session_blocks_final_result(self):
        result = p.exchange([sys.executable, '-c', 'print("{}")'], os.environ, b'', None, None, self.ref, None, False)
        self.assertFalse(result['sessionRecorded'])
        self.assertEqual(result['error'], 'SESSION_ID_MISSING')
        self.assertFalse(r.history(self.home))

    def test_transport_failure_still_records_announced_id(self):
        event = json.dumps(dict(sessionId=self.sid, proof='e'*64, base='f'*40))
        args = [sys.executable, '-c', f'print({event!r}, flush=True); raise SystemExit(1)']
        with self.assertRaisesRegex(ValueError, 'WORKER_TRANSPORT'):
            p.exchange(args, os.environ, b'', None, None, self.ref, None, False)
        self.assertEqual(r.history(self.home)[0]['sessionId'], self.sid)

    def test_expiry_and_separate_index(self):
        r.remember(self.home, self.ref, self.sid, 'docker')
        with self.assertRaisesRegex(ValueError, 'NO_SEALED_SESSION'):
            r.lookup(self.home, self.ref, self.image, self.docker)
        r.save(self.record, self.seal)
        self.clock.return_value = r.TTL+99
        engine = Mock()
        self.assertEqual(r.collect(self.home, self.docker, engine)['waiting'], 1)
        engine.assert_not_called()
        self.assertEqual(r.lookup(self.home, self.ref, self.image, self.docker), self.seal)
        self.clock.return_value += 1
        with self.assertRaisesRegex(ValueError, 'SESSION_EXPIRED'):
            r.lookup(self.home, self.ref, self.image, self.docker)
        self.assertEqual(r.collect(self.home, self.docker, engine)['released'], 1)
        self.assertFalse(self.record.exists())
        self.assertEqual(r.history(self.home)[0]['sessionId'], self.sid)
        self.assertEqual(r.collect(self.home, self.docker, engine)['released'], 0)
        self.assertEqual(len(self.commands), 3)

    def test_crash_before_stop_grants_full_window_on_verified_stop(self):
        r.save(self.record, dict(self.seal, sealedAt=0))
        self.obj['State'].update(Running=True, Status='running')
        self.assertEqual(r.collect(self.home, self.docker, Mock())['failed'], 1)
        self.assertEqual(r.read(self.record)['sealedAt'], 0)
        self.clock.return_value += r.TTL
        self.obj['State'].update(Running=False, Status='exited')
        self.assertEqual(r.collect(self.home, self.docker, Mock())['waiting'], 1)
        self.assertEqual(r.read(self.record)['sealedAt'], self.clock.return_value)

    def test_ambiguous_evidence_prevents_removal(self):
        r.save(self.record, self.seal)
        self.clock.return_value += r.TTL
        for delta in [dict(Mounts=['host']), dict(Image='changed'), dict(Id='x'*64),
                      dict(Config=dict(Labels={})), dict(State=dict(Running=True, Status='running')),
                      dict(HostConfig=dict(self.obj['HostConfig'], Privileged=True))]:
            with self.subTest(delta=delta), patch.dict(self.obj, delta):
                self.assertEqual(r.collect(self.home, self.docker, Mock())['failed'], 1)
        self.assertTrue(all(cmd[1] == 'inspect' for cmd in self.commands))
        self.assertTrue(self.record.exists())

    def test_no_legacy_repair_or_cross_repository_reuse(self):
        r.save(self.record, self.seal)
        with self.assertRaisesRegex(ValueError, 'RETENTION_EVIDENCE'):
            r.lookup(self.home, dict(self.ref, repo='9'*64), self.image, self.docker)
        r.save(self.record, dict(self.seal, sessionId=None))
        with self.assertRaisesRegex(ValueError, 'SESSION_ID_MISSING'):
            r.lookup(self.home, self.ref, self.image, self.docker)
        self.assertEqual(self.commands, [])

    def test_repair_requires_original_seal_and_preserves_slot_seven(self):
        state = self.home/self.ref['repo']
        key = self.ref['batch']
        batch = state/key
        batch.mkdir(parents=True)
        p.write(state/'latest.json', key)
        task = dict(state='blocked', calls=3, peak=9424, short=True, error='PROGRESS_TIMEOUT',
                    budget=dict(calls=3, peak=9424, pendingTools=0, unmatchedTools=0),
                    task='finish the archive writer', files=['archive.py'], acceptance='test the archive writer')
        report = dict(batch=key, tasks=[dict(state='review') for _ in range(6)]+[task],
                      parallel=7, base='f'*40, image=self.image, mode='docker', smoke=False,
                      pendingReview=False, effort='ultra', webAccount='p'+'5'*32, provider='ws')
        p.write(batch/'status.json', report)
        args = Namespace(action='handoff', batch=key, value='task7')
        cfg = dict(image=self.image, mode='docker', webAccount=report['webAccount'], webProvider='ws')
        self.enterContext(patch.object(p, 'local_engine'))
        self.enterContext(patch.object(p, 'head', return_value=report['base']))
        self.enterContext(patch.object(p, 'command', self.docker))
        run = self.enterContext(patch.object(p, 'run'))
        handoff = p.records(self.home, state, args)
        args.action = 'emergency'
        args.receipt = handoff['receipt']
        with self.assertRaisesRegex(ValueError, 'NO_SEALED_SESSION'):
            p.records(self.home, state, args, cfg)
        r.save(self.record, self.seal)
        with self.assertRaisesRegex(ValueError, 'REPAIR_SCOPE_CHANGED'):
            p.records(self.home, state, args, dict(cfg, webAccount='p'+'6'*32))
        with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
            p.records(self.home, state, Namespace(**{**vars(args), 'receipt': 'invalid'}), cfg)
        self.assertFalse(self.commands)
        run.assert_not_called()
        p.records(self.home, state, args, cfg)
        run.assert_called_once()
        _, _, config, plan, smoke, parent = run.call_args.args
        self.assertFalse(smoke)
        self.assertEqual(config['_resume']['slot'], 'task7')
        self.assertEqual(config['_resume']['peak'], task['peak'])
        self.assertEqual((parent['batch'], parent['callsBefore']), (key, 3))
        self.assertEqual([job['files'] for job in plan['tasks']], [['archive.py']])
        self.assertEqual(p.read(batch/'status.json'), report)
        # A manual emergency still requires a fresh receipt and the same sealed scope.
        rejected = 'UPSTREAM_CREDENTIAL_REJECTED'
        failure = dict(code=rejected, status=400, source='task_complete', retryable=False)
        for field, value in [('error', rejected), ('workerError', rejected), ('providerFailure', failure)]:
            with self.subTest(field=field), patch.object(p, 'run') as emergency:
                report['tasks'][-1] = {**task, field: value}
                p.write(batch/'status.json', report)
                with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
                    p.records(self.home, state, args, cfg)
                args.receipt = p.records(self.home, state, Namespace(action='handoff', batch=key))['receipt']
                emergency.assert_not_called()
                p.records(self.home, state, args, cfg)
                emergency.assert_called_once_with(self.home, state, config, plan, False, parent)
                self.assertEqual(config['_resume'], dict(self.ref, calls=3, peak=9424))
                self.assertEqual(r.read(self.record), self.seal)
        report['tasks'][-1] = task
        p.write(batch/'status.json',report)
        args.receipt=p.records(self.home,state,Namespace(action='handoff',batch=key))['receipt']
        child_key = 'run-'+'8'*32
        child_dir = state/child_key
        child_dir.mkdir()
        child = dict(report, batch=child_key, originBatch=key, parallel=1, tasks=[task], parent=parent)
        p.write(child_dir/'status.json', child)
        p.write(state/'latest.json', child_key)
        with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
            p.records(self.home, state, args, cfg)
        p.records(self.home, state, Namespace(action='handoff', batch=child_key))
        p.records(self.home, state, args, cfg)
        self.assertEqual(run.call_count, 2)
        self.assertEqual(p.read(batch/'status.json'), report)
        r.save(self.record, dict(self.seal, usedBy=child_key))
        with self.assertRaisesRegex(ValueError, 'REPAIR_ALREADY_STARTED'):
            p.records(self.home, state, args, cfg)


class RepairTipTest(unittest.TestCase):
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.key = 'run-'+'1'*32
        self.tip = 'run-'+'2'*32
        self.job = dict(task='review original repository code', files=['review.md'],
                        acceptance='test evidence and original ownership', calls=9, state='blocked')
        self.report = dict(batch=self.key, base='a'*40, mode='docker', image='sha256:'+'b'*64,
                           webAccount='p'+'3'*32, provider='ws', effort='ultra', tasks=[self.job])
        self.child = dict(self.report, batch=self.tip, originBatch=self.key, smoke=False,
                          pendingReview=False, tasks=[dict(self.job, calls=12)],
                          parent=dict(batch=self.key, emergency=True, slot='task1',
                                      base=self.report['base'], callsBefore=9))
        self.directory = self.state/self.tip
        self.directory.mkdir()
        p.write(self.state/'latest.json', self.tip)
        self.save_child()

    def save_child(self):
        p.write(self.directory/'status.json', self.child)
        _, proof = p.review_material(self.directory, self.child)
        p.write(self.directory/'read.json', proof)

    def test_current_original_and_reviewed_sibling_are_allowed(self):
        p.repair_tip(self.state, self.report)
        for status in ('blocked', 'review'):
            self.child['tasks'][0]['state'] = status
            self.save_child()
            p.repair_tip(self.state, self.report)
        p.write(self.state/'latest.json', self.key)
        p.repair_tip(self.state, self.report)

    def test_unrelated_or_changed_scope_cannot_unlock_old_batch(self):
        for field, value in (('base', 'c'*40), ('mode', 'local'), ('image', 'sha256:'+'c'*64),
                             ('webAccount', 'p'+'4'*32), ('provider', 'free'), ('effort', 'high'),
                             ('originBatch', 'run-'+'5'*32), ('batch', self.key), ('applied', True), ('smoke', True)):
            with self.subTest(field=field):
                old = dict(self.child)
                self.child[field] = value
                self.save_child()
                with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
                    p.repair_tip(self.state, self.report)
                self.child = old
        for field, value in (('batch', 'run-'+'5'*32), ('emergency', False), ('slot', 'task2'),
                             ('slot', '../task1'), ('base', 'c'*40), ('callsBefore', 8)):
            with self.subTest(parent=field):
                old = dict(self.child['parent'])
                self.child['parent'][field] = value
                self.save_child()
                with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
                    p.repair_tip(self.state, self.report)
                self.child['parent'] = old

    def test_unfinished_or_unread_repair_is_rejected(self):
        for status in ('running', 'queued', 'held'):
            self.child['tasks'][0]['state'] = status
            self.save_child()
            with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
                p.repair_tip(self.state, self.report)
        self.child['tasks'][0]['state'] = 'blocked'
        self.save_child()
        for content in (None, 'wrong receipt'):
            receipt = self.directory/'read.json'
            if content is None:receipt.unlink()
            else:p.write(receipt, content)
            with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
                p.repair_tip(self.state, self.report)
        self.child.pop('pendingReview')
        self.save_child()
        with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
            p.repair_tip(self.state, self.report)

    def test_changed_original_job_and_changed_note_are_rejected(self):
        for field, value in (('task', 'another original assignment'), ('files', ['other.md']),
                             ('acceptance', 'test something different')):
            original = self.child['tasks'][0][field]
            self.child['tasks'][0][field] = value
            self.save_child()
            with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
                p.repair_tip(self.state, self.report)
            self.child['tasks'][0][field] = original
        self.save_child()
        (self.directory/'task1.md').write_text('changed handoff', encoding='utf8')
        with self.assertRaisesRegex(ValueError, 'READ_HANDOFF'):
            p.repair_tip(self.state, self.report)
