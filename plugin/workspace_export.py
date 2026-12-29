"""Export a verified stopped workspace. Never start a container or read its environment."""
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import subprocess as sp
import sys
import tarfile
import tempfile
import time
import threading
import uuid

MAX_BYTES = 256 * 1024 * 1024
MAX_FILES = 20000
HEX = r'[a-f0-9]{64}'
SLOT = r'task(?:[1-9]|[12][0-9]|3[0-2])'


def check(value, code='EXPORT_EVIDENCE'):
    if not value:
        raise ValueError(code)


def read(path, limit=2*1024*1024):
    path = Path(path)
    check(path.resolve() == path)
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    with os.fdopen(os.open(path, flags), 'rb') as stream:
        info = os.fstat(stream.fileno())
        check(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= limit)
        return json.loads(stream.read(limit+1))


def docker(*args):
    result = sp.run(['docker', *args], capture_output=True, timeout=30)
    check(result.returncode == 0, 'EXPORT_CONTAINER_UNAVAILABLE')
    check(len(result.stdout) <= 2*1024*1024)
    return result.stdout


def target(root, mode, account, batch, slot):
    check(isinstance(account, str) and re.fullmatch(r'p[a-f0-9]{32}|original|developer', account))
    check(isinstance(slot, str) and re.fullmatch(SLOT, slot), 'EXPORT_SLOT')
    if mode == 'codex':
        check(isinstance(batch, str) and re.fullmatch(r'run-[a-f0-9]{32}', batch), 'EXPORT_BATCH')
        candidates = []
        for workspace in root.iterdir():
            if re.fullmatch(HEX, workspace.name) and workspace.is_dir() and not workspace.is_symlink():
                file = workspace/batch/'status.json'
                if file.is_file():
                    candidates.append((workspace, read(file)))
        check(len(candidates) == 1, 'EXPORT_BATCH')
        workspace, report = candidates[0]
        check(report.get('batch') == batch and report.get('mode') == 'docker'
              and report.get('smoke') is False and report.get('webAccount') == account, 'EXPORT_SCOPE')
        tasks = report.get('tasks', [])
        index = int(slot[4:])-1
        check(index < len(tasks), 'EXPORT_SLOT')
        row = tasks[index]
        check(row.get('state') == 'blocked' or row.get('short') is True, 'EXPORT_NOT_BLOCKED')
        origin, original_slot = batch, slot
        parent = report.get('parent') or {}
        if parent.get('emergency') is True:
            origin, original_slot = parent.get('batch'), parent.get('slot')
        check(isinstance(origin, str) and re.fullmatch(r'run-[a-f0-9]{32}', origin)
              and isinstance(original_slot, str) and re.fullmatch(SLOT, original_slot))
        seal = read(root/'sealed'/(origin+'-'+original_slot+'.json'))
        check(seal.get('repo') == workspace.name and seal.get('batch') == origin
              and seal.get('slot') == original_slot and seal.get('usedBy') in (None, batch)
              or seal.get('repo') == workspace.name and seal.get('batch') == batch and seal.get('slot') == slot,
              'EXPORT_SCOPE')
        expected = {'label': ('pirten.codex.worker.v1', '.'.join([workspace.name, origin, original_slot])),
                    'image': seal.get('image')}
        return seal.get('cid'), '/tmp/pirten-job/repo', expected, row
    check(mode == 'dsh' and isinstance(batch, str) and re.fullmatch(HEX, batch), 'EXPORT_BATCH')
    plan = read(root/batch/'plan.json')
    check(plan.get('version') == 2 and plan.get('account') == account, 'EXPORT_SCOPE')
    final = read(root/batch/(slot+'.final'))
    row = final.get('metrics') or {}
    check(row.get('sealed') is True and not row.get('released') and not row.get('retiring'), 'EXPORT_NOT_SEALED')
    result = final.get('result') or {}
    check(row.get('error') or row.get('gitAudit') == 'review' or result.get('exit')
          or type(row.get('calls')) is int and row['calls'] < 18, 'EXPORT_NOT_BLOCKED')
    prepared = read(root/batch/(slot+'.prepared'))
    key = 'p'+batch[:15]
    expected = {'label': ('pirten.workspace.v2', batch), 'name': '/pirten-'+key+'-'+slot}
    return prepared.get('cid'), '/workspace-wt/'+key+'/'+slot, expected, row


def verify(cid, expected):
    check(isinstance(cid, str) and re.fullmatch(HEX, cid), 'EXPORT_CONTAINER_UNAVAILABLE')
    objects = json.loads(docker('inspect', '--type', 'container', cid))
    check(isinstance(objects, list) and len(objects) == 1)
    info = objects[0]
    host, state, config = info['HostConfig'], info['State'], info['Config']
    label, value = expected['label']
    check(info['Id'] == cid and config.get('Labels', {}).get(label) == value
          and not info.get('Mounts') and not host.get('Privileged')
          and host.get('NetworkMode') in ('bridge', 'none')
          and 'ALL' in (host.get('CapDrop') or [])
          and 'no-new-privileges' in (host.get('SecurityOpt') or [])
          and not state.get('Running') and state.get('Status') == 'exited', 'EXPORT_NOT_SEALED')
    if 'image' in expected:
        check(info.get('Image') == expected['image'], 'EXPORT_SCOPE')
    if 'name' in expected:
        check(info.get('Name') == expected['name'], 'EXPORT_SCOPE')
    return state.get('StartedAt'),state.get('FinishedAt')


def excluded(parts):
    folded = [p.casefold() for p in parts]
    names = {'.codex', '.agents', '.secrets', '.ssh', '.aws', 'auth.json', 'credentials.json'}
    return (any(p in names or p.startswith('.env') or p.endswith(('.dpapi', '.key', '.pem', '.pfx', '.p12')) for p in folded)
            or '.git' in folded and ('config' in folded or 'hooks' in folded)
            or folded == ['.git'])


def pack(source, output, metadata):
    files, omissions, seen = [], [], set()
    total = count = 0
    with tarfile.open(fileobj=source, mode='r|*') as incoming, tarfile.open(name=None if hasattr(output,'write') else output, mode='w:gz',fileobj=output if hasattr(output,'write') else None) as archive:
        for member in incoming:
            name = PurePosixPath(member.name)
            check(not name.is_absolute() and '..' not in name.parts and chr(92) not in member.name and ':' not in member.name,
                  'EXPORT_UNSAFE_PATH')
            check(len(member.name)<=4096, "EXPORT_UNSAFE_PATH")
            parts = name.parts[1:]
            if not parts:
                continue
            relative = '/'.join(parts)
            check(relative not in seen, 'EXPORT_DUPLICATE')
            seen.add(relative)
            count += 1
            check(count <= MAX_FILES, 'EXPORT_SIZE_LIMIT')
            if member.isdir():
                continue
            if not member.isfile() or excluded(parts):
                omissions.append(dict(path=relative, reason='link_or_special' if not member.isfile() else 'private_configuration'))
                continue
            check(0 <= member.size <= MAX_BYTES-total, 'EXPORT_SIZE_LIMIT')
            body = incoming.extractfile(member).read(MAX_BYTES-total+1)
            check(len(body) == member.size, 'EXPORT_TRUNCATED')
            total += len(body)
            item = tarfile.TarInfo('repo/'+relative)
            item.size = len(body)
            item.mode = 0o700 if member.mode & 0o111 else 0o600
            archive.addfile(item, io.BytesIO(body))
            files.append(dict(path='repo/'+relative, bytes=len(body), sha256=hashlib.sha256(body).hexdigest()))
        manifest = dict(version=1, **metadata, files=files, omitted=omissions,
                        exclusions=['account credentials', 'raw conversations', 'runtime configuration', 'links and special files'],
                        warning='Source files and Git objects may contain sensitive project data. Review locally before sharing.')
        body = json.dumps(manifest, ensure_ascii=False, indent=2).encode()
        item = tarfile.TarInfo('EXPORT-MANIFEST.json')
        item.mode, item.size = 0o600, len(body)
        archive.addfile(item, io.BytesIO(body))
    return dict(files=len(files), bytes=total, omitted=len(omissions))


def export(request):
    check(isinstance(request, dict) and set(request) == {'root', 'mode', 'account', 'batch', 'slot'})
    root = Path(request['root'])
    check(root.is_absolute() and root.resolve() == root and root.is_dir())
    mode, account, batch, slot = (request[k] for k in ('mode', 'account', 'batch', 'slot'))
    cid, path, expected, row = target(root, mode, account, batch, slot)
    stamp=verify(cid, expected)
    dest = root/'exports'
    dest.mkdir(mode=0o700, exist_ok=True)
    check(dest.resolve() == dest and dest.is_dir())
    name = 'Pirten-blocked-'+slot+'-'+uuid.uuid4().hex+'.tar.gz'
    final = dest/name
    metadata = dict(mode=mode, batch=batch, slot=slot, exportedAt=time.time_ns()//1000000,
                    calls=row.get('calls') if type(row.get('calls')) is int else None,
                    error=row.get('error') if isinstance(row.get('error'), str) and re.fullmatch(r'[A-Z][A-Z_0-9]{1,63}', row['error']) else None,
                    gitHistory='Included when stored within the workspace. Shared DSH Git objects are outside this export.')
    proc = timer = None
    try:
        with tempfile.TemporaryFile() as error:
            proc = sp.Popen(['docker', 'cp', cid+':'+path, '-'], stdout=sp.PIPE, stderr=error)
            timer=threading.Timer(90,proc.kill)
            timer.start()
            # The archive is incomplete until the stopped-container check succeeds again.
            with os.fdopen(os.open(final, os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600), 'wb') as output:
                detail = pack(proc.stdout, output, metadata)
            proc.stdout.close()
            check(proc.wait(timeout=15) == 0, 'EXPORT_COPY_FAILED')
        check(verify(cid, expected)==stamp,'EXPORT_NOT_SEALED')
        with final.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        return dict(file=str(final), name=name, size=final.stat().st_size, sha256=digest, **detail)
    except BaseException:
        if proc is not None and proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)
        final.unlink(missing_ok=True)
        raise
    finally:
        if timer is not None:timer.cancel()


if __name__ == '__main__':
    try:
        request = json.loads(sys.stdin.buffer.read(8193))
        print(json.dumps(export(request)))
    except Exception as error:
        code = str(error) if isinstance(error, ValueError) and re.fullmatch(r'EXPORT_[A-Z_]+', str(error)) else 'EXPORT_FAILED'
        print(json.dumps(dict(error=code)))
        sys.exit(1)
