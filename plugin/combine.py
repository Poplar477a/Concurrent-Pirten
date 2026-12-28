"""Combine disjoint audited changes, without executing any archived scripts."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
import tempfile


MAX_INPUT = 512 * 1024  # 32 slots x 48 paths x 180 characters plus JSON fields


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def git(folder, *args):
    return sp.check_output(['git', '--no-optional-locks', '--no-replace-objects',
                            '-c', 'core.hooksPath=' + os.devnull, '-c', 'core.fsmonitor=false',
                            '-C', str(folder), *args],
                           stdin=sp.DEVNULL, stderr=sp.DEVNULL, text=True).rstrip('\n')


def trusted(path):
    require(path.resolve() == path and not path.is_symlink(), 'invalid vault path')
    if os.name == 'posix':
        info = path.stat()
        require(info.st_uid == os.geteuid() and info.st_mode & 0o022 == 0,
                'unsafe vault permissions')


def verify(path, sha):
    require((path / '.git').is_dir(), 'invalid repository')
    trusted(path)
    trusted(path / '.git')
    require(git(path, 'rev-parse', 'HEAD') == sha, 'commit mismatch')
    require(Path(git(path, 'rev-parse', '--show-toplevel')) == path
            and not git(path, 'status', '--porcelain'), 'invalid or dirty worktree')


def normalize(batch, jobs):
    require(isinstance(jobs, list) and 1 <= len(jobs) <= 32, 'invalid job count')
    seen, owned, prefixes = set(), set(), set()
    normalized = []
    for job in jobs:
        require(isinstance(job, dict), 'invalid job')
        owner = job.get('batch', batch)
        slot, head, files = job['slot'], job['head'], job['files']
        require(re.fullmatch('[a-f0-9]{64}', owner) and re.fullmatch('task[0-9]+', slot)
                and re.fullmatch('[a-f0-9]{40}', head), 'invalid source')
        require((owner, slot) not in seen, 'duplicate source')
        seen.add((owner, slot))
        require(isinstance(files, list) and 1 <= len(files) <= 48, 'invalid ownership count')
        for file in files:
            require(len(file) <= 180 and re.fullmatch(r'[\w-][\w.-]*(/[\w-][\w.-]*)*', file, re.ASCII)
                    and all(not s.endswith('.') for s in file.split('/')), 'invalid path')
            key = file.casefold()
            ancestors = {key[:i] for i, ch in enumerate(key) if ch == '/'}
            require(key not in owned and key not in prefixes
                    and not owned.intersection(ancestors), 'overlapping ownership')
            owned.add(key)
            prefixes.update(ancestors)
        normalized.append(dict(batch=owner, slot=slot, head=head, files=sorted(files)))
    return sorted(normalized, key=lambda item: (item['batch'], item['slot']))


def combine(batch, project, base, jobs, root=Path('/'), *, partial=False):
    require(re.fullmatch('[a-f0-9]{64}', batch) and re.fullmatch('zone-[a-f0-9]{28}', project)
            and re.fullmatch('[a-f0-9]{40}', base), 'invalid baseline')
    normalized = normalize(batch, jobs)
    check_plans = partial or any('batch' in j for j in jobs)
    jobs = normalized
    audit, src = root / 'audit', root / 'workspace' / project
    parent = audit / batch
    trusted(audit)
    trusted(src.parent)
    verify(src, base)
    owners = {j['batch'] for j in jobs}
    mixed = partial or owners != {batch}
    identity = [batch, project, base, jobs]
    if partial:
        identity.append('partial')
    key = hashlib.sha256(json.dumps(identity,
                         sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    target = parent / ('mix-' + key[:24] if mixed else 'combined')
    require(target.resolve() == target and not target.is_symlink(), 'invalid target')

    # Shallow archives need the original plan to establish project and base.
    # Legacy one-batch invocations still work without a saved plan.
    plans = {}
    if check_plans:
        require((root / 'plans').is_dir(), 'missing source plan')
        trusted(root / 'plans')
        for owner in owners | {batch}:
            path = root / 'plans' / owner
            require(path.is_file(), 'missing source plan')
            trusted(path)
            plan = json.loads(path.read_text(encoding='utf-8'))
            require(plan['w']['project'] == project and plan['head'] == base,
                    'different project or base')
            tasks = plan['w']['tasks']
            plans[owner] = {t['slot']: sorted(t['owned_files']) for t in tasks}
            require(len(tasks) == len(plans[owner]), 'ambiguous source plan')
    for job in jobs:
        owner, slot = job['batch'], job['slot']
        if check_plans:
            require(plans[owner].get(slot) == job['files'], 'ownership differs from source plan')
        trusted(audit / owner)
        verify(audit / owner / slot, job['head'])

    # The first batch may have no successful archive of its own.
    if partial and batch not in owners and not parent.exists():
        parent.mkdir(mode=0o700)
    require(parent.is_dir(), 'invalid destination')
    trusted(parent)

    # Recheck the source identities even on a cache hit. Older unmarked
    # combined repositories must match the reconstructed tree before reuse.
    receipt = target / '.git' / 'dsh-combine.json'
    if target.exists():
        trusted(target)
        trusted(target / '.git')
        head = git(target, 'rev-parse', 'HEAD')
        verify(target, head)
        require(git(target, 'rev-parse', 'HEAD^') == base, 'combined parent mismatch')
        if receipt.exists():
            trusted(receipt)
            require(receipt.is_file() and json.loads(receipt.read_text()) == [key, head],
                    'cached input mismatch')
            return dict(source=str(target), head=head)

    with tempfile.TemporaryDirectory(prefix='.combine-', dir=parent) as stage:
        tmp = Path(stage) / 'repo'
        git(root, 'clone', '-q', '--no-local', '--depth', '1', '--no-tags', str(src), str(tmp))
        git(tmp, 'remote', 'remove', 'origin')
        verify(tmp, base)
        for job in jobs:
            path = audit / job['batch'] / job['slot']
            git(tmp, 'fetch', '-q', '--update-shallow', '--no-tags', str(path), 'HEAD')
            require(git(tmp, 'rev-parse', 'FETCH_HEAD') == job['head'], 'source changed')
            diff = git(tmp, 'diff', '--raw', '--no-renames', '--no-ext-diff',
                       '--ignore-submodules=none', '-z', base, job['head'])
            entries = diff.rstrip('\0').split('\0') if diff else []
            require(len(entries) % 2 == 0, 'invalid diff')
            for meta in entries[::2]:
                require(meta.split()[1] in ('100644', '100755', '000000'),
                        'unsupported file type')
            files = entries[1::2]
            require(files and set(files) <= set(job['files']), 'diff outside ownership')
            git(tmp, '--literal-pathspecs', 'restore', '--source=' + job['head'],
                '--staged', '--worktree', '--', *files)
        tree = git(tmp, 'write-tree')
        if not target.exists():
            git(tmp, '-c', 'user.name=DSH', '-c', 'user.email=local@example.invalid', 'commit',
                '-qm', 'Combine verified isolated slots')
            head = git(tmp, 'rev-parse', 'HEAD')
            (tmp / '.git' / receipt.name).write_text(json.dumps([key, head]))
            os.rename(tmp, target)

    head = git(target, 'rev-parse', 'HEAD')
    verify(target, head)
    require(git(target, 'rev-parse', 'HEAD^') == base
            and git(target, 'rev-parse', 'HEAD^{tree}') == tree, 'combined tree mismatch')
    return dict(source=str(target), head=head)


def main(argv, stream, root=Path('/')):
    require(len(argv) in (3, 4), 'invalid argument count')
    batch, project, base = argv[:3]
    partial = len(argv) == 4 and argv[3] == '--partial'
    raw = stream.read(MAX_INPUT + 1) if len(argv) == 3 or partial else argv[3].encode('utf-8')
    require(0 < len(raw) <= MAX_INPUT, 'invalid input length')
    jobs = json.loads(raw.decode('utf-8'))
    return combine(batch, project, base, jobs, root, partial=partial)


if __name__ == '__main__':
    os.umask(0o077)
    require(os.name == 'posix' and os.geteuid() == 0, 'vault root required')
    print(json.dumps(main(sys.argv[1:], sys.stdin.buffer)))
