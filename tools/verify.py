"""Check an unmodified source snapshot. Use --prepare to unpack the local zod dependency."""
import argparse
import csv
import hashlib
import subprocess
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / 'vendor/zod-3.25.76.zip'
MODULES = ROOT / 'plugin/node_modules'

def require(ok, label):
    if not ok:
        raise SystemExit('Verification failed: ' + label)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def git(*args, data=None):
    return subprocess.check_output(['git', '-C', str(ROOT), *args], input=data)

def rows(name):
    with (ROOT / 'audit' / name).open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream, delimiter='\t'))

def safe(root, name):
    path = PurePosixPath(name)
    require(bool(path.parts) and not path.is_absolute() and '..' not in path.parts
            and not any(c in name for c in ('\\', ':')), name)
    f = root.joinpath(*path.parts)
    require(f.resolve() == f.absolute() and f.resolve().is_relative_to(ROOT), name)
    return f

def verify_local():
    items = rows('r2-paths.tsv')
    require(len(items) == len({r['r2Path'] for r in items}) == 769, 'r2 mapping')
    require(len({(r['branch'],r['path']) for r in items}) == len(items), 'duplicate mapping')
    extracted = {}
    with zipfile.ZipFile(VENDOR) as z:
        for r in items:
            if r['branch'] != 'main':
                continue
            name = r['path']
            if '!' in name:
                file, part = name.split('!',1)
                require(safe(ROOT,file) == VENDOR and part.startswith('zod/'), name)
                b = z.read(part)
                extracted[part] = b
            else:
                # The main branch evolves. Check current content via main.tsv.
                continue
            require(digest(b) == r['sha256'], name)
        require(len(z.namelist()) == len(extracted) == 596 and set(z.namelist()) == set(extracted), 'zod')
    for row in rows('main.tsv'):
        require(digest(safe(ROOT,row['path']).read_bytes()) == row['sha256'], row['path'])
    print('Main snapshot OK. All 596 vendored dependency files verified.')
    return items, extracted

def prepare(extracted):
    # Only create missing files. Never overwrite a local dependency.
    dest = {safe(MODULES,n): data for n,data in extracted.items()}
    for f,b in dest.items():
        require(not f.exists() or (f.is_file() and f.read_bytes() == b), str(f))
    for f,b in dest.items():
        if not f.exists():
            f.parent.mkdir(parents=True, exist_ok=True)
            with f.open('xb') as stream:
                stream.write(b)
    print('Offline dependency ready under plugin/node_modules/zod.')

def resolve_ref(name):
    for ref in ('refs/heads/'+name,'refs/remotes/origin/'+name):
        if subprocess.run(['git','-C',str(ROOT),'show-ref','--verify','--quiet',ref]).returncode == 0:
            return ref
    raise SystemExit('Missing branch '+name+'. Clone the supplied bundle with all branches.')

def verify_branches(items):
    telemetry = rows('telemetry.tsv')
    for r in telemetry:
        items.append(r)
    requested = {}
    for r in items:
        if r['branch'] == 'main' and '!' not in r['path']:
            requested['baseline',r['path']] = r
        elif r['branch'] != 'main':
            requested[r['branch'],r['path']] = r
    refs = {branch:resolve_ref(branch) for branch in {b for b,_ in requested} if branch!='baseline'}
    require(set(refs) == {'archive/legacy','reference/platform','fixtures/telemetry'}, 'branch list')
    # The original archive and GitHub use different Git object formats.
    # File digests in the audit manifests remain identical in both repositories.
    object_format = git('rev-parse', '--show-object-format').decode().strip()
    identities = {
        'sha1': (
            '1cbb69341d7836e305a785070c83f54c41ee3c37',
            '7fa39f3e4f9ffd3206334d6cf0b45ab664b91432',
            'b5d48cc1a99c93eb815364629a82b49f84f4de23',
        ),
        'sha256': (
            '34c0944756a5a277769432298f33a22cd41f206d6a49f5cbd9be47d444490edc',
            'd283a2ade4d2fe80f9010aa3501998c88e5d9f9e578c7673ac1c186c1109e275',
            'f3bc681248abacf46f2e09aaaef3706a8ce603affb2a86ce0fec4e92c4eced65',
        ),
    }
    require(object_format in identities, 'unsupported Git object format')
    refs['baseline'], base_tree, telemetry_tree = identities[object_format]
    specs = [refs[branch]+':'+path for branch,path in requested]
    raw = git('cat-file','--batch',data=('\n'.join(specs)+'\n').encode())
    pos = 0
    for row in requested.values():
        end = raw.index(b'\n',pos)
        header = raw[pos:end].split()
        require(len(header)==3 and header[1]==b'blob', row['path'])
        size = int(header[2])
        pos = end+1
        require(digest(raw[pos:pos+size])==row['sha256'],row['path'])
        pos += size+1
    require(pos==len(raw), 'git batch')
    for branch,tree in [('fixtures/telemetry-base', base_tree),
                        ('fixtures/telemetry', telemetry_tree)]:
        require(git('rev-parse',resolve_ref(branch)+'^{tree}').decode().strip()==tree,branch)
    print('All 769 r2 paths and both original telemetry trees verified.')

def rewrite_main():
    path = ROOT / 'audit' / 'main.tsv'
    raw = path.read_text(encoding='utf-8-sig')
    lines = raw.splitlines()
    require(bool(lines), 'empty main.tsv')
    header, body = lines[0], lines[1:]
    require(header.split('\t') == ['path', 'sha256'], 'main.tsv header')
    rows_out, changed = [], 0
    for line in body:
        if not line.strip():
            continue
        parts = line.split('\t')
        require(len(parts) == 2, 'main.tsv row')
        name, old = parts
        file = safe(ROOT, name)
        require(file.is_file(), 'missing ' + name)
        new = digest(file.read_bytes())
        if new != old:
            changed += 1
        rows_out.append(name + '\t' + new)
    path.write_bytes(('\ufeff' + header + '\n' + '\n'.join(rows_out) + '\n').encode('utf-8'))
    print('Updated audit/main.tsv entries:', changed)

if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prepare',action='store_true',help='restore the packaged dependency offline')
    parser.add_argument('--all',action='store_true',help='also check reference and historical Git branches')
    parser.add_argument('--write',action='store_true',help='rewrite audit/main.tsv hashes from the current working tree before verifying')
    opt=parser.parse_args()
    if opt.write:
        rewrite_main()
    entries,library = verify_local()
    if opt.all:
        verify_branches(entries)
    if opt.prepare:
        prepare(library)
