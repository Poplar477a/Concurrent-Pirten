"""Explicit Docker check that nested Python failures block staging. No model calls."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--image', required=True)
parser.add_argument('--installed', action='store_true')
options = parser.parse_args()
plugin = Path(__file__).resolve().parents[1]/'plugins/pirten/scripts/pirten.py'
if options.installed:
    plugin = Path.home()/'.codex/plugins/cache/pirten-local/pirten/1.3.2/scripts/pirten.py'
sha = lambda value: hashlib.sha256(value).hexdigest()

for object_format in ('sha1', 'sha256'):
    with tempfile.TemporaryDirectory(prefix='pirten-nested-acceptance-') as temp:
        repo = Path(temp)/'repo'
        repo.mkdir()
        env = {key: os.environ[key] for key in ('PATH', 'LANG', 'LC_ALL', 'DOCKER_HOST', 'SystemRoot') if key in os.environ}
        env['HOME'] = temp
        if os.name == 'nt':
            # Path.home() uses USERPROFILE and the Docker client needs its local context.
            env['USERPROFILE'] = temp
            env['DOCKER_CONFIG'] = os.environ.get('DOCKER_CONFIG', str(Path.home()/'.docker'))
            for key in ('TEMP', 'TMP', 'PATHEXT', 'COMSPEC', 'LOCALAPPDATA', 'APPDATA'):
                if key in os.environ:
                    env[key] = os.environ[key]
        def git(*args):
            return subprocess.check_output(['git', '-C', str(repo), *args], env=env, stderr=subprocess.DEVNULL)
        def call(*args, status=0):
            result = subprocess.run([sys.executable, '-B', str(plugin), '--repo', str(repo), *args],
                                    env=env, timeout=125, capture_output=True)
            value = json.loads(result.stdout)
            assert result.returncode == status, (result.returncode, value.get('error'))
            return value
        git('init', '-q', '--object-format='+object_format)
        original = b'value = 1\nbad = True\nstop = False\n'
        (repo/'count.py').write_bytes(original)
        (repo/'tests/z').mkdir(parents=True)
        (repo/'tests/test_a.py').write_text('import unittest, count\nclass Top(unittest.TestCase):\n def test_value(self): self.assertEqual(count.value, 2)\n def run(self, result):\n  super().run(result)\n  if count.stop: result.stop()\n  return result\n')
        (repo/'tests/z/test_nested.py').write_text('import unittest, count\nclass Nested(unittest.TestCase):\n def test_value(self): self.assertFalse(count.bad)\n')
        git('add', '.')
        git('-c', 'user.name=Pirten', '-c', 'user.email=local@example.invalid', 'commit', '-qm', 'fixture')
        base = git('rev-parse', 'HEAD').decode().strip()
        index = git('write-tree').strip()
        profile = call('--image', options.image, 'init', 'docker')
        state = Path(profile['profile']).parent
        batch_id = 'run-'+'d'*32
        batch = state/batch_id
        batch.mkdir()
        (state/'latest.json').write_text(json.dumps(batch_id))
        body = '\n'.join('## %d. fixture\nchecked' % n for n in range(1, 6))
        (batch/'task1.md').write_bytes(body.encode())
        for early_stop, valid in ((True, False), (False, False), (False, True)):
            candidate = b'value = 2\nbad = '+(b'False' if valid else b'True')+b'\nstop = '+(b'True' if early_stop else b'False')+b'\n'
            (repo/'count.py').write_bytes(candidate)
            diff = git('diff', '--binary')
            (repo/'count.py').write_bytes(original)
            git('update-index', '--refresh')
            (batch/'task1.patch').write_bytes(diff)
            task = dict(state='review', note=sha(body.encode()), handoffExists=True, files=['count.py'],
                        patch=sha(diff), changed=['count.py'], calls=0, budget=dict(calls=0, stage='offline'))
            report = dict(mode='docker', image=options.image, batch=batch_id, tasks=[task], base=base, smoke=False, pendingReview=True)
            (batch/'status.json').write_text(json.dumps(report))
            receipt = call('handoff')['receipt']
            result = call('--batch', batch_id, '--receipt', receipt, '--verify', 'python-unittest', 'apply', status=0 if valid else 2)
            tests = result['projectTests']
            if early_stop:
                assert tests['reason'] == 'RUNNER_ERROR' and not result['applied']
                assert git('write-tree').strip() == index
                assert not git('status', '--porcelain')
            else:
                assert tests['testFiles'] == ['tests/test_a.py', 'tests/z/test_nested.py']
            if valid:
                assert result['applied'] and tests['passed'] == 2 and not tests['failed']
                assert git('write-tree').decode().strip() == tests['tree']
                assert git('show', ':count.py') == candidate
            elif not early_stop:
                assert not result['applied'] and tests['passed'] == tests['failed'] == 1
                assert git('write-tree').strip() == index
                assert not git('status', '--porcelain')
            assert git('rev-parse', 'HEAD').decode().strip() == base
        print(object_format, 'early stop and nested failure blocked apply, corrected candidate staged tested tree, 0 model calls')
