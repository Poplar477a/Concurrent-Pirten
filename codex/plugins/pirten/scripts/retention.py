"""User-local session index and lifecycle of dedicated Codex Docker workers."""
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
import uuid

_policy = json.loads(Path(__file__).with_name('session-policy.json').read_bytes())
if (_policy.get('version') != 1 or type(_policy.get('retentionMs')) is not int or _policy['retentionMs'] <= 0
        or type(_policy.get('sessionLimit')) is not int or _policy['sessionLimit'] <= 0):
    raise ValueError('SESSION_POLICY_INVALID')
TTL = _policy['retentionMs']
LIMIT = _policy['sessionLimit']
ID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
HEX = re.compile(r'[0-9a-f]{64}')
BATCH = re.compile(r'run-[0-9a-f]{32}')
SLOT = re.compile(r'task(?:[1-9]|[12][0-9]|3[0-2])')
LABEL = 'pirten.codex.worker.v1'
_mutex = threading.Lock()  # The caller holds active.lock across processes.


def check(ok, code='RETENTION_EVIDENCE'):
    if not ok:
        raise ValueError(code)


def now_ms():
    return time.time_ns() // 1_000_000


def save(file, value):
    file.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
    check(not file.parent.is_symlink())
    tmp = file.with_name(uuid.uuid4().hex + '.tmp')
    try:
        with os.fdopen(os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), 'w', encoding='utf8') as stream:
            json.dump(value, stream, separators=(',', ':'))
            stream.flush()
            os.fsync(stream.fileno())
        tmp.replace(file)
    finally:
        tmp.unlink(missing_ok=True)


def read(file):
    check(not file.parent.is_symlink() and not file.is_symlink() and file.is_file() and file.stat().st_size <= 262144)
    check(file.stat().st_nlink == 1)
    return json.loads(file.read_bytes())


def matches(pattern, value):
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def valid_ref(row):
    return (isinstance(row, dict) and matches(HEX, row.get('repo', '')) and matches(BATCH, row.get('batch', ''))
            and matches(SLOT, row.get('slot', '')))


def history(home):
    path = home/'recent-sessions.json'
    check(not path.is_symlink(), 'SESSION_INDEX_INVALID')
    entries = read(path) if path.exists() else []
    fields = {'sessionId', 'repo', 'batch', 'slot', 'at', 'mode'}
    check(isinstance(entries, list) and len(entries) <= LIMIT and all(
        valid_ref(r) and set(r) == fields and matches(ID, r['sessionId']) and type(r['at']) is int and 0 < r['at'] < 8640000000000000
        and r['mode'] in ('docker', 'local') for r in entries), 'SESSION_INDEX_INVALID')
    check(len({r['sessionId'] for r in entries}) == len(entries), 'SESSION_INDEX_INVALID')
    return entries


def remember(home, ref, sid, mode):
    check(valid_ref(ref) and matches(ID, sid) and mode in ('docker', 'local'), 'SESSION_ID_INVALID')
    with _mutex:
        entries = history(home)
        row = dict(sessionId=sid, repo=ref['repo'], batch=ref['batch'], slot=ref['slot'], at=now_ms(), mode=mode)
        entries = [row] + [r for r in entries if r['sessionId'] != sid]
        save(home/'recent-sessions.json', entries[:LIMIT])


def seal_path(home, ref):
    check(valid_ref(ref))
    return home/'sealed'/(ref['batch'] + '-' + ref['slot'] + '.json')


def label(ref):
    return '.'.join(ref[k] for k in ('repo', 'batch', 'slot'))


def create(home, ref, image, args, command):
    path = seal_path(home, ref)
    check(not path.exists() and not path.is_symlink() and re.fullmatch(r'sha256:[a-f0-9]{64}', image))
    cid = command(['docker', 'create', '--label', LABEL+'='+label(ref), *args]).decode().strip()
    check(matches(HEX, cid))
    row = dict(ref, cid=cid, image=image, created=now_ms(), sealedAt=0)
    try:
        save(path, row)
    except Exception:
        # Only the just-created, never-started container can be rolled back here.
        command(['docker', 'rm', cid])
        raise
    return row


def verify(row, command, *, cleanup=False):
    check(valid_ref(row) and matches(HEX, row['cid']) and re.fullmatch(r'sha256:[0-9a-f]{64}', row['image']))
    obj, = json.loads(command(['docker', 'inspect', '--type', 'container', row['cid']]))
    cfg, host, state = obj['Config'], obj['HostConfig'], obj['State']
    check(obj['Id'] == row['cid'] and obj['Image'] == row['image'] and cfg['Labels'].get(LABEL) == label(row)
          and not obj['Mounts'] and not host['Privileged'] and not host['AutoRemove'] and not host.get('CapAdd')
          and 'ALL' in host['CapDrop'] and 'no-new-privileges' in host['SecurityOpt']
          and host['LogConfig']['Type'] == 'none'
          and host['NetworkMode'] in ('bridge', 'none') and not state['Running']
          and state['Status'] in (('exited', 'created') if cleanup else ('exited',)), 'CONTAINER_MISMATCH')


def lookup(home, ref, image, command):
    path = seal_path(home, ref)
    check(path.exists(), 'NO_SEALED_SESSION')
    row = read(path)
    check(valid_ref(row) and label(row) == label(ref) and row['image'] == image)
    check(type(row['sealedAt']) is int and type(row['created']) is int and 0 < row['created'] <= row['sealedAt'] <= now_ms() < row['sealedAt'] + TTL, 'SESSION_EXPIRED')
    check(matches(ID, row.get('sessionId', '')) and matches(HEX, row.get('proof', '')), 'SESSION_ID_MISSING')
    check(isinstance(row.get('base'), str) and re.fullmatch(r'[0-9a-f]{40}(?:[0-9a-f]{24})?', row['base']))
    verify(row, command)
    return row


def collect(home, command, local_engine):
    # Caller holds active.lock. A running or ambiguous container is never forcibly removed.
    summary = dict(released=0, waiting=0, failed=0)
    directory = home/'sealed'
    check(not directory.is_symlink())
    checked = False
    now = now_ms()
    for path in directory.glob('run-*-task*.json'):
        try:
            row = read(path)
            check(path == seal_path(home, row) and type(row['sealedAt']) is int and type(row['created']) is int)
            stamp = row['sealedAt']
            check(0 < row['created'] <= (stamp or now) <= now)
            if stamp and stamp + TTL > now:
                summary['waiting'] += 1
                continue
            if not checked:
                local_engine()
                checked = True
            verify(row, command, cleanup=True)
            if not row['sealedAt']:
                # A crashed coordinator never recorded the end. Grant a full window from first verified stop.
                save(path, dict(row, sealedAt=now))
                summary['waiting'] += 1
                continue
            check(read(path) == row)
            command(['docker', 'rm', row['cid']])
            path.unlink()
            summary['released'] += 1
        except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.TimeoutExpired):
            summary['failed'] += 1
    return summary
