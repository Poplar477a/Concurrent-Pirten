"""Compare immutable Git trees across shallow, independently owned vault copies."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys


def require(ok):
    if not ok:
        raise ValueError('BASELINE_CHAIN_INVALID')


def git(path, *args):
    return subprocess.check_output(
        ['git', '--no-optional-locks', '--no-replace-objects',
         '-c', 'core.hooksPath=' + os.devnull, '-c', 'core.fsmonitor=false',
         '-C', str(path), *args], stdin=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, timeout=20)


def checked(path, head):
    require(re.fullmatch('[a-f0-9]{40}', head) and path.resolve() == path)
    require((path / '.git').resolve() == path / '.git')
    require(Path(git(path, 'rev-parse', '--show-toplevel').decode().strip()) == path)
    require(git(path, 'rev-parse', 'HEAD').decode().strip() == head)
    require(not git(path, 'status', '--porcelain'))


def tree(path):
    files = {}
    for entry in git(path, 'ls-tree', '-rz', 'HEAD').split(b'\0'):
        if entry:
            meta, name = entry.split(b'\t', 1)
            files[name] = meta
    return files


def compare(root, chain):
    require(0 < len(chain) <= 128)
    previous = chain[0]['head']
    workspace = chain[0]['workspace']
    for record in chain:
        sid, batch = record['session'], record['id']
        require(all(re.fullmatch('[0-9a-f]{64}', value) for value in (workspace, sid, batch)))
        require(record['head'] == previous and record['workspace'] == workspace)
        require(record['project'] == 'zone-' + sid[:28])
        parent = root / 'workspace' / record['project']
        checked(parent, previous)
        owner = parent / '.git' / 'dsh-owner'
        require(owner.resolve() == owner and json.loads(owner.read_text()) == [workspace, sid])
        if record is chain[0]:
            before = tree(parent)
        source, head = record['next']['source'], record['next']['head']
        require(re.fullmatch('/audit/' + batch + '/(?:combined|mix-[a-f0-9]{24})', source))
        path = root / source[1:]
        checked(path, head)
        receipt = path / '.git' / 'dsh-combine.json'
        require(receipt.resolve() == receipt)
        key, applied = json.loads(receipt.read_text())
        require(re.fullmatch('[0-9a-f]{64}', key) and applied == head)
        require(path.name == 'combined' or path.name == 'mix-' + key[:24])
        require(git(path, 'rev-parse', 'HEAD^').decode().strip() == previous)
        previous = head
    after = tree(path)
    changed = [p.decode('utf8') for p in before.keys() | after.keys()
               if before.get(p) != after.get(p)]
    require(len(changed) <= 8192)
    return sorted(changed)


if __name__ == '__main__':
    print(json.dumps(compare(Path('/'), json.load(sys.stdin))))
