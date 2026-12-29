"""Opaque worktree snapshots in the isolated vault. Never extract worker archives."""
import gzip, hashlib, json, os, re, shutil, sys, tarfile, tempfile
from pathlib import Path

mode, batch, slot, kind, *extra = sys.argv[1:]
if (not re.fullmatch('[0-9a-f]{64}', batch) or not re.fullmatch('[a-z][a-z0-9_-]{0,31}', slot)
        or kind not in ('work', 'git')):
    raise ValueError('invalid identity')
os.umask(0o077)
root = Path('/recovery') / batch / slot
for part in (root.parent.parent, root.parent, root):
    if mode == 'save':
        part.mkdir(mode=0o700, exist_ok=True)
    if part.resolve() != part or not part.is_dir():
        raise ValueError('invalid vault path')
path = root / (kind + '.tar.gz')

def digest(file):
    h = hashlib.sha256()
    with file.open('rb') as stream:
        for block in iter(lambda: stream.read(1048576), b''):
            h.update(block)
    return h.hexdigest()

if mode == 'save':
    # The receiver in isolation.mjs has already verified length and transfer digest.
    expected = slot + '/.git' if kind == 'work' else '.git/HEAD'
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
        pending = Path(tmp.name)
    try:
        with gzip.open(pending, 'wb', compresslevel=1) as out:
            shutil.copyfileobj(sys.stdin.buffer, out, 1048576)
        with pending.open('rb') as check:
            os.fsync(check.fileno())
        with tarfile.open(pending, 'r:gz') as tar:
            if not tar.getmember(expected).isfile():
                raise ValueError('missing Git marker')
        os.replace(pending, path)
    finally:
        pending.unlink(missing_ok=True)
elif not path.is_file() or path.is_symlink() or path.stat().st_nlink != 1:
    raise ValueError('invalid work archive')
elif mode == 'digest':
    print(digest(path))
elif mode == 'read' and kind == 'work':
    name, proof = extra
    if not re.fullmatch(r'[\w.-]+(?:/[\w.-]+)*', name) or '..' in name.split('/') or digest(path) != proof:
        raise ValueError('invalid draft receipt')
    with tarfile.open(path, 'r:gz') as tar:
        members = [item for item in tar if item.name == slot + '/' + name]
        if len(members) != 1 or not members[0].isfile() or not 0 < members[0].size <= 100000:
            raise ValueError('invalid draft')
        print(json.dumps(tar.extractfile(members[0]).read().decode('utf8')))
else:
    raise ValueError('invalid operation')
