"""Read-only verification for the merged or individual DSH/Pirten source archives."""
from pathlib import Path, PurePosixPath
import sys, hashlib
root=Path(__file__).resolve().parent
def check():
 items={}
 sums=sorted(root.glob('SHA256SUMS*.txt'))
 if not sums:raise ValueError('Missing manifest')
 for manifest in sums:
  for row in manifest.read_text(encoding='utf8').splitlines():
   want,name=row.split('  ',1)
   rel=PurePosixPath(name)
   if rel.is_absolute() or '..' in rel.parts or '\\' in name or ':' in name:
    raise ValueError('Unsupported path')
   f=root.joinpath(*rel.parts)
   if not f.resolve().is_relative_to(root) or f.is_symlink() or not f.is_file():
    raise ValueError('Missing or unsafe file: '+name)
   if hashlib.sha256(f.read_bytes()).hexdigest()!=want:
    raise ValueError('Content mismatch: '+name)
   if items.setdefault(name,want)!=want:raise ValueError('Manifest conflict: '+name)
 extra=[p for p in root.rglob('*') if p.is_file() and p not in sums and p.relative_to(root).as_posix() not in items]
 print('Verified',len(items),'files across',len(sums),'manifest(s). Additional files:',len(extra))
 if '--strict' in sys.argv and extra: raise ValueError('Unexpected files: '+str(extra[:3]))
if __name__=='__main__':check()
