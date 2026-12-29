"""Explicit distribution checks. No installer, provider or user account is invoked."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from zipfile import ZipFile

from build_editions import build, DSH, WINDOWS, LINUX, TERMINAL, EDITIONS, WEB


class Editions(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temp.cleanup)
        cls.base = Path(cls.temp.name)
        cls.out = cls.base/'archives'
        cls.out.mkdir()
        build(cls.out)
        cls.folders = {}
        for name in EDITIONS:
            archive, = cls.out.glob('Pirten-'+name+'-*.zip')
            folder = cls.base/name
            cls.folders[name] = folder
            with ZipFile(archive) as bundle:
                assert bundle.testzip() is None
                bundle.extractall(folder)
                for member in bundle.infolist():
                    if member.filename in ('codex/pirten', 'codex/install.sh'):
                        assert member.external_attr >> 16 & 0o111 == 0o111
                        (folder/member.filename).chmod(0o755)

    def run_local(self, name, *args, ok=True):
        home = self.base/'home'/name
        home.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ, HOME=str(home), USERPROFILE=str(home), CODEX_HOME=str(home/'.codex'),
                   POWERSHELL_TELEMETRY_OPTOUT='1', POWERSHELL_UPDATECHECK='Off')
        result = subprocess.run(args, cwd=self.folders[name], env=env, timeout=30,
                                stdin=subprocess.DEVNULL, capture_output=True, encoding='utf8')
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        return result.stdout

    def test_repeatable_and_separate(self):
        other = self.base/'repeat'
        other.mkdir()
        build(other)
        sums = (self.out/'Pirten-SHA256SUMS.txt').read_bytes()
        self.assertEqual(sums, (other/'Pirten-SHA256SUMS.txt').read_bytes())
        for line in sums.decode('ascii').splitlines():
            digest, name = line.split('  ')
            self.assertEqual(hashlib.sha256((self.out/name).read_bytes()).hexdigest(), digest)
        for name, folder in self.folders.items():
            self.assertEqual((folder/'codex').is_dir(), name != DSH)
            self.assertEqual((folder/'plugin/native.mjs').exists(), name == DSH)
            self.assertEqual((folder/'codex/plugins/pirten/scripts/web_vault.py').exists(), name == WINDOWS)
            if name != DSH:
                for file in WEB:
                    self.assertEqual((folder/'plugin'/file).exists(), name != TERMINAL)
        self.assertFalse(any(self.folders[TERMINAL].rglob('*.html')))

    @unittest.skipIf(os.name == 'nt', 'Linux launcher')
    def test_linux_launchers(self):
        for name in [LINUX, TERMINAL]:
            self.assertIn('并发', self.run_local(name, './codex/pirten', 'panel', 'show'))
            self.assertIn('emergency', self.run_local(name, './codex/pirten', '--help'))
            self.assertEqual(json.loads(self.run_local(name, './codex/pirten', 'sessions')), dict(limit=128, sessions=[]))
        self.run_local(TERMINAL, './codex/pirten', 'web', ok=False)

    @unittest.skipUnless(shutil.which('pwsh'), 'requires PowerShell 7')
    def test_powershell_launcher(self):
        cmd = ['pwsh', '-NoProfile', '-File', 'codex/pirten.ps1']
        self.assertIn('并发', self.run_local(WINDOWS, *cmd, 'panel', 'show'))
        self.assertIn('emergency', self.run_local(WINDOWS, *cmd, '--help'))

    def test_dashboards(self):
        for name in (DSH, WINDOWS, LINUX):
            target = ('dashboard', 'createDashboard') if name == DSH else ('codex-web', 'createCodexWeb')
            script = """
import {once} from 'node:events'
const mod=await import('./plugin/%s.mjs')
const server=mod.%s({port:0})
await once(server,'listening')
try{
 const origin='http://127.0.0.1:'+server.address().port
 const page=await (await fetch(origin+'/')).text()
 const health=await (await fetch(origin+'/health',{headers:{'X-Pirten-View':'1'}})).json()
 if(!page.includes('Pirten')||!health.ok)throw Error('invalid dashboard')
}finally{server.closeAllConnections();server.close()}
""" % target
            self.run_local(name, 'node', '--input-type=module', '-e', script)


if __name__ == '__main__':
    unittest.main()
