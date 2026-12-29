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
PANEL = ('error-view.mjs', 'workspace-export.mjs', 'workspace_export.py', 'credential_store.mjs', 'codex-accounts.mjs', 'codex-control.mjs', 'codex-retention.mjs', 'codex-state.mjs', 'limits.mjs',
         'operators.mjs', 'session-policy.mjs', 'session-policy.json', 'profile.mjs', 'safe-text.mjs', 'terminal.mjs', 'terminal-input.mjs', 'terminal-view.mjs')
WEB = ('codex-web.mjs', 'panel-http.mjs', 'dashboard.html', 'view.js')
PLUGIN = ('LICENSE', '.codex-plugin/plugin.json', 'profiles/docker.json', 'profiles/local.json',
          'profiles/worker.toml', 'scripts/acceptance.py', 'scripts/budget.py', 'scripts/check_calls.py',
          'scripts/pirten.py', 'scripts/retention.py', 'scripts/session-policy.json', 'scripts/project-check.py', 'scripts/network-check.py', 'scripts/public_source.py', 'scripts/worker.py',
          'scripts/provider_error.py', 'scripts/content_safety.py', 'scripts/credential_store.mjs',
          'scripts/worker-AGENTS.md', 'scripts/worker-SKILL.md', 'skills/pirten/SKILL.md', 'skills/pirten/START.md')


def manifest(edition):
    files = ['LICENSE', 'docs/accounts.md', 'docs/retries.md', 'docs/workspace-export.md']
    executable = []
    if edition == DSH:
        installer = (ROOT/'plugin/install.ps1').read_text(encoding='utf8')
        group = re.search(r'\$runtimeFiles=@\(([^)]+)\)', installer)[1]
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
        files += ['codex/.agents/plugins/marketplace.json', 'codex/uninstall.py', 'codex/.dockerignore', 'codex/Dockerfile',
                  'codex/examples/plan.json']
        if edition == WINDOWS:
            files += ['codex/install.ps1', 'codex/pirten.ps1', 'codex/plugins/pirten/scripts/web_vault.py']
        else:
            executable = ['codex/install.sh', 'codex/pirten']
            files += executable
    else:
        raise ValueError('unknown edition')
    return files, executable


def release_version(value):
    number = r'(?:0|[1-9][0-9]*)'
    identifier = rf'(?:{number}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
    pattern = rf'{number}\.{number}\.{number}(?:-{identifier}(?:\.{identifier})*)?'
    if len(value) > 100 or not re.fullmatch(pattern, value):
        raise ValueError('release must be a semantic version without build metadata')
    return value


def build(output, *, release=None):
    if release is not None:
        release_version(release)
    _, zod = verify_local()
    sums = []
    for edition in EDITIONS:
        files, executable = manifest(edition)
        metadata = 'plugin/package.json' if edition == DSH else 'codex/plugins/pirten/.codex-plugin/plugin.json'
        version = json.loads((ROOT/metadata).read_text(encoding='utf8'))['version']
        if not re.fullmatch(r'\d+\.\d+\.\d+', version):
            raise ValueError('invalid version')
        filename = f'Pirten-{edition}-{release or version}.zip'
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
                guide += b'\n' + checked_file(ROOT, 'docs/editions/terminal.md').read_bytes().replace(b'../accounts.md', b'docs/accounts.md')
            (stage/'README.md').write_bytes(guide)
            digest = build_zip(stage, output/filename, [*files, 'README.md'], executable=executable)
        sums.append(f'{digest}  {filename}\n')
        print(filename, len(files) + 1, 'files')
    (output/'Pirten-SHA256SUMS.txt').write_bytes(''.join(sums).encode('ascii'))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, help='destination directory')
    parser.add_argument('--release', type=release_version, help='bundle release version for all archive names')
    args = parser.parse_args()
    build(args.output, release=args.release)
