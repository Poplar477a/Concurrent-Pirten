"""Offline checks of an already audited candidate tree. Never consult account settings."""
import hashlib
import json
from pathlib import Path
import re
import subprocess

RUNNERS = ('node-test', 'python-unittest')
DRIVER = Path(__file__).with_name('project-check.py')
_MAX_FILES = 10_000
_MAX_BYTES = 64 * 1024 * 1024


def _add_path(directory, name):
    try:
        parts = name.decode('utf-8').split('/')
    except UnicodeDecodeError:
        raise ValueError('TREE_SCOPE') from None
    if re.search(rb'[\x00-\x1f\x7f\\]', name):
        raise ValueError('TREE_SCOPE')

    # Each directory keeps the original spelling of its children. None marks a file.
    for i, part in enumerate(parts):
        key = part.casefold()
        if key in ('', '.', '..', '.git'):
            raise ValueError('TREE_SCOPE')
        if i == len(parts) - 1:
            if key in directory:
                raise ValueError('TREE_SCOPE')
            directory[key] = None
        else:
            child = directory.setdefault(key, (part, {}))
            if child is None or child[0] != part:
                raise ValueError('TREE_SCOPE')
            directory = child[1]


def manifest(meta, object_format):
    """Bind the copy to every Git blob, file mode and relative path before executing it."""
    if not isinstance(meta, bytes) or object_format not in ('sha1', 'sha256'):
        raise ValueError('TREE_SCOPE')
    width = {'sha1': 40, 'sha256': 64}[object_format]
    if not meta.endswith(b'\0'):
        raise ValueError('TREE_INCOMPLETE')
    if meta.count(b'\0') > _MAX_FILES:
        raise ValueError('TREE_LIMIT')
    root, rows, size = {}, [], 0
    for line in meta[:-1].split(b'\0'):
        if not line:
            raise ValueError('TREE_INCOMPLETE')
        fields, _, name = line.partition(b'\t')
        header = re.fullmatch(rb'(100644|100755) blob ([0-9a-f]+) +([0-9]+)', fields)
        if not header or len(header[2]) != width or not name:
            raise ValueError('TREE_SCOPE')
        mode, oid, length = header.groups()
        _add_path(root, name)
        # Bound decimal conversion even for oversized or zero-padded inputs.
        length = length.lstrip(b'0') or b'0'
        if len(length) > len(str(_MAX_BYTES)):
            raise ValueError('TREE_LIMIT')
        size += int(length)
        if size > _MAX_BYTES:
            raise ValueError('TREE_LIMIT')
        rows.append(mode + b' ' + oid + b'\t' + name + b'\0')
    return hashlib.sha256(b''.join(sorted(rows))).hexdigest()


def outcome(row):
    """Keep only fixed errors or validated counters. Never copy test output to the host report."""
    if not isinstance(row, dict) or 'exit' not in row:
        raise ValueError('INVALID_RESULT')
    code = row['exit']
    # Linux subprocesses report an exit status byte or a negated signal number.
    if code is not None and (type(code) is not int or not -64 <= code <= 255):
        raise ValueError('INVALID_RESULT')
    keys = ('passed', 'failed', 'skipped')
    if 'reason' in row:
        reason = row['reason']
        if (any(key in row for key in keys) or type(reason) is not str
                or reason not in ('RUNNER_ERROR', 'TREE_CHANGED', 'NO_TESTS', 'TIMEOUT')
                or (reason in ('TREE_CHANGED', 'TIMEOUT') and code is not None)
                or (reason == 'NO_TESTS' and code not in (None, 0))):
            raise ValueError('INVALID_RESULT')
        return dict(ok=False, exit=code, reason=reason)
    counts = [row.get(k) for k in keys]
    if (not all(type(n) is int and n >= 0 for n in counts) or not any(counts)
            or code != int(counts[1] > 0)):
        raise ValueError('INVALID_RESULT')
    passed, failed, skipped = counts
    scope = {}
    if 'testFiles' in row:
        files = row['testFiles']
        if (not isinstance(files, list) or len(files) > _MAX_FILES or not files
                or not all(isinstance(f,str) for f in files) or files != sorted(set(files))
                or not all(isinstance(f, str) and f.startswith('tests/') and f.endswith('.py')
                           and not any(p in ('', '.', '..') for p in f.split('/'))
                           and not re.search(r'[\x00-\x1f\x7f\\]', f) for f in files)):
            raise ValueError('INVALID_RESULT')
        scope['testFiles'] = files
    return dict(ok=passed > 0 and not failed and not skipped, exit=code,
                passed=passed, failed=failed, skipped=skipped, **scope)


def run(image, archive, runner, digest, object_format, env):
    if runner not in RUNNERS or not re.fullmatch(r'sha256:[a-f0-9]{64}', image):
        raise ValueError('INVALID_RUNNER')

    def docker(*args, data=None, timeout=30):
        p = subprocess.run(['docker', *args], input=data, stdin=subprocess.DEVNULL if data is None else None,
                           capture_output=True, timeout=timeout, env=env)
        if p.returncode:
            raise ValueError('TEST_CONTAINER_FAILED')
        return p.stdout.strip()

    info = json.loads(docker('info', '--format', '{{json .}}'))
    limits = {'memory': info.get('MemoryLimit') is True, 'pids': info.get('PidsLimit') is True,
              'cpu': info.get('CpuCfsQuota') is True and info.get('CpuCfsPeriod') is True}
    args = ['--ulimit', 'cpu=80:85', '--ulimit', 'nofile=1024:1024', '--ulimit', 'nproc=256:256']
    if limits['memory']:
        args += ['--memory', '1g']
        if info.get('SwapLimit') is True:
            args += ['--memory-swap', '1g']
    if limits['pids']:
        args += ['--pids-limit', '256']
    if limits['cpu']:
        args += ['--cpus', '2']
    # The extractor owns the files. Tests run as a separate unprivileged UID without capabilities.
    cid = docker('run', '-d', '--rm', '--init', '--pull=never', '--network=none', '--read-only',
                 '--user=0:0', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                 '--tmpfs', '/workspace:rw,nosuid,nodev,size=96m,mode=0755',
                 '--tmpfs', '/tmp:rw,nosuid,nodev,size=96m,mode=1777',
                 *args, '--entrypoint', 'sleep', image, '180').decode('ascii')
    if not re.fullmatch(r'[a-f0-9]{64}', cid):
        raise ValueError('TEST_CONTAINER_FAILED')
    try:
        docker('exec', '-i', cid, 'tar', '-C', '/workspace', '--no-same-owner', '--no-same-permissions',
               '-xf', '-', data=archive.read_bytes())
        docker('exec', cid, 'chmod', '-R', 'a-w', '/workspace')
        raw = docker('exec', '--user', '65534:65534', '-w', '/workspace', cid, 'python3', '-I', '-B', '-c',
                     DRIVER.read_text(encoding='utf8'), runner, digest, object_format, timeout=100)
        return dict(outcome(json.loads(raw)), cgroupLimits=limits)
    finally:
        docker('rm', '--force', cid)
