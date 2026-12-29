"""Build the four local distributions without reading user configuration."""
import argparse
import json
from pathlib import Path
import re
import tempfile

from edition_zip import build_zip, checked_file
from verify import ROOT, verify_local

DSH = 'Windows-DeepSeekHarness'
WINDOWS = 'Windows-Codex-CLI-Web'
LINUX = 'Linux-Codex-CLI-Web'
TERMINAL = 'Linux-Codex-CLI-CLI'
EDITIONS = (DSH, WINDOWS, LINUX, TERMINAL)
PANEL = ('codex-accounts.mjs', 'codex-control.mjs', 'codex-retention.mjs', 'codex-state.mjs', 'limits.mjs',
         'operators.mjs', 'session-policy.mjs', 'session-policy.json', 'profile.mjs', 'safe-text.mjs', 'terminal.mjs', 'terminal-input.mjs', 'terminal-view.mjs')
WEB = ('codex-web.mjs', 'panel-http.mjs', 'dashboard.html', 'view.js')
PLUGIN = ('LICENSE', '.codex-plugin/plugin.json', 'profiles/docker.json', 'profiles/local.json',
          'profiles/worker.toml', 'scripts/acceptance.py', 'scripts/budget.py', 'scripts/check_calls.py',
          'scripts/pirten.py', 'scripts/retention.py', 'scripts/session-policy.json', 'scripts/project-check.py', 'scripts/network-check.py', 'scripts/public_source.py', 'scripts/worker.py',
          'scripts/worker-AGENTS.md', 'scripts/worker-SKILL.md', 'skills/pirten/SKILL.md', 'skills/pirten/START.md')


def manifest(edition):
    files = ['LICENSE']
    executable = []
    if edition == DSH:
        installer = (ROOT/'plugin/install.ps1').read_text(encoding='utf8')
        group = re.search(r'foreach\(\$name in ([^)]+)\)\{', installer)[1]
        runtime = re.findall(r"'([^']+)'", group)
        if not {'native.mjs', 'dashboard.mjs', 'package.json', 'worker-SKILL.md'} <= set(runtime):
            raise ValueError('DSH copy list missing runtime files')
        files.extend('plugin/' + name for name in runtime + ['install.ps1', 'preset.yml', 'cordis.patch.yml', 'SKILL.md'])
        files += ['vendor/LICENSE.zod', 'runtime/check_calls.py']
    elif edition in (WINDOWS, LINUX, TERMINAL):
        files.extend('plugin/' + name for name in PANEL)
        if edition != TERMINAL:
            files.extend('plugin/' + name for name in WEB)
        files.extend('codex/plugins/pirten/' + name for name in PLUGIN)
        files += ['codex/.agents/plugins/marketplace.json', 'codex/.dockerignore', 'codex/Dockerfile',
                  'codex/examples/plan.json']
        if edition == WINDOWS:
            files += ['codex/install.ps1', 'codex/pirten.ps1', 'codex/plugins/pirten/scripts/web_vault.py']
        else:
            executable = ['codex/install.sh', 'codex/pirten']
            files += executable
    else:
        raise ValueError('unknown edition')
    return files, executable


def build(output):
    _, zod = verify_local()
    sums = []
    for edition in EDITIONS:
        files, executable = manifest(edition)
        metadata = 'plugin/package.json' if edition == DSH else 'codex/plugins/pirten/.codex-plugin/plugin.json'
        version = json.loads((ROOT/metadata).read_text(encoding='utf8'))['version']
        if not re.fullmatch(r'\d+\.\d+\.\d+', version):
            raise ValueError('invalid version')
        filename = f'Pirten-{edition}-{version}.zip'
        with tempfile.TemporaryDirectory() as tmp:
            stage = Path(tmp)
            for name in files:
                source = checked_file(ROOT, name)
                (stage/name).parent.mkdir(parents=True, exist_ok=True)
                (stage/name).write_bytes(source.read_bytes())
            guide = checked_file(ROOT, 'docs/editions/' + edition + '.md').read_bytes()
            if edition == DSH:
                for name, content in zod.items():
                    member = 'plugin/node_modules/' + name
                    (stage/member).parent.mkdir(parents=True, exist_ok=True)
                    (stage/member).write_bytes(content)
                    files.append(member)
            else:
                guide += b'\n' + checked_file(ROOT, 'docs/editions/terminal.md').read_bytes()
            (stage/'README.md').write_bytes(guide)
            digest = build_zip(stage, output/filename, [*files, 'README.md'], executable=executable)
        sums.append(f'{digest}  {filename}\n')
        print(filename, len(files) + 1, 'files')
    (output/'Pirten-SHA256SUMS.txt').write_bytes(''.join(sums).encode('ascii'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, help='destination directory')
    build(parser.parse_args().output)
