"""Write a reproducible ZIP from an explicit list of local runtime files."""
import hashlib
import ntpath
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import tempfile
import zipfile


def reserved(part):
    if hasattr(ntpath, 'isreserved'):
        return ntpath.isreserved(part)
    return PureWindowsPath(part).is_reserved()


def checked_file(root, name):
    path = PurePosixPath(name)
    if (not path.parts or path.is_absolute() or path.as_posix() != name or '\\' in name
            or ':' in name or any(ord(c) < 32 or c in '<>"|?*' for c in name)):
        raise ValueError('invalid archive path')
    current = root
    for part in path.parts:
        lower = part.casefold()
        if (part.endswith((' ', '.')) or reserved(part)
                or lower.startswith('.env') or lower in {'.git', '.secrets', 'auth.json', 'limits.json'}
                or lower.endswith(('.key', '.p12', '.pfx', '.pem', '.dpapi'))
                or lower.startswith('pirten-') and lower.endswith('.sh')):
            raise ValueError('disallowed archive member')
        current /= part
        if current.is_symlink() or getattr(current, 'is_junction', lambda: False)():
            raise ValueError('link in archive source')
    if not current.is_file():
        raise ValueError('expected regular file')
    return current


def build_zip(root, output, files, *, executable=()):
    names = sorted(files)
    scripts = set(executable)
    if not names or len(set(n.casefold() for n in names)) != len(names) or not scripts.issubset(names):
        raise ValueError('invalid archive manifest')
    root, output = Path(root).resolve(), Path(output)
    sources = [(name, checked_file(root, name)) for name in names]
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as tmp:
        pending = Path(tmp.name)
    try:
        with zipfile.ZipFile(pending, 'w') as archive:
            for name, source in sources:
                item = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
                item.create_system = 3
                item.external_attr = (0o100755 if name in scripts else 0o100644) << 16
                archive.writestr(item, source.read_bytes(), compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        digest = hashlib.sha256(pending.read_bytes()).hexdigest()
        os.replace(pending, output)
        return digest
    finally:
        pending.unlink(missing_ok=True)
