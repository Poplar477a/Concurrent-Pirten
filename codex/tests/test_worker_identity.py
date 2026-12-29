import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

scripts = Path(__file__).resolve().parents[1]/'plugins/pirten/scripts'
sys.path.insert(0, str(scripts))
import worker


class Identity(unittest.TestCase):
    def test_fresh_worker_can_commit_without_a_global_git_identity(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            work = root/'repo'
            work.mkdir()
            (root/'home').mkdir()
            (work/'seed.txt').write_text('fixture\n')
            (root/'budget.py').write_bytes((scripts/'budget.py').read_bytes())
            import json
            (root/'task.json').write_text(json.dumps(dict(slot='task1', prompt='offline', files=['result.txt'], smoke=True)))
            original = subprocess.check_output
            def command(args, **kwargs):
                if args == ['/fake/codex', '--version']:
                    return b'codex-cli 0.180.0\n'
                return original(args, **kwargs)
            previous = Path.cwd()
            try:
                with patch.dict(os.environ, {'HOME': str(root/'empty-home'), 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'}), patch.object(worker.shutil, 'which', return_value='/fake/codex'), patch.object(worker.sp, 'check_output', side_effect=command):
                    result = worker.process(root)
                    self.assertIsNone(result['error'])
                    self.assertEqual(original(['git', 'config', '--local', 'user.name'], cwd=work).strip(), b'Pirten')
                    subprocess.run(['git', 'commit', '-qm', 'first worker change'], cwd=work, check=True, capture_output=True)
                    self.assertEqual(original(['git', 'log', '-1', '--format=%ae'], cwd=work).strip(), b'local@example.invalid')
                    self.assertFalse((root/'empty-home/.gitconfig').exists())
            finally:
                os.chdir(previous)
