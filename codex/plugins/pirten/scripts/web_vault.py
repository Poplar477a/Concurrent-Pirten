"""Windows-only DPAPI storage for imported Codex web credentials."""

import json
import os
import re
import sys
from pathlib import Path


_ACCOUNT = re.compile(r"p[0-9a-f]{32}\Z")
_KEY = re.compile(r"[a-zA-Z0-9._-]{12,512}\Z")
_ACTOR = re.compile(r"[a-zA-Z0-9._+ /=-]{1,4096}\Z")
_FIELDS = frozenset(("account", "provider", "key", "actor"))
_MAX_INPUT_BYTES = 16 * 1024


def _is_windows():
    return os.name == "nt"


def _dpapi(raw, protect):
    """Load pirten.py only when a credential operation actually needs it."""
    from pirten import dpapi

    return dpapi(raw, protect)


def _validate_account_provider(account, provider):
    if not isinstance(account, str) or not _ACCOUNT.fullmatch(account):
        raise ValueError("invalid account")
    if provider not in ("free", "ws"):
        raise ValueError("invalid provider")


def _validate_record(account, provider, key, actor):
    _validate_account_provider(account, provider)
    if not isinstance(key, str) or not _KEY.fullmatch(key):
        raise ValueError("invalid key")
    if not isinstance(actor, str):
        raise ValueError("invalid actor")
    if provider == "free":
        if actor != "":
            raise ValueError("unexpected actor")
    elif not _ACTOR.fullmatch(actor) or not actor.strip():
        raise ValueError("invalid actor")


def _path(root, account):
    _validate_account_provider(account, "free")
    return Path(root) / (account + ".dpapi")


def _encode(account, provider, key, actor):
    record = {"account": account, "provider": provider, "key": key, "actor": actor}
    return json.dumps(record, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")


def save(root, account, provider, key, actor):
    """Protect and exclusively create one account-bound credential file."""
    _validate_record(account, provider, key, actor)
    path = _path(root, account)
    protected = _dpapi(_encode(account, provider, key, actor), True)
    path.parent.mkdir(parents=True, exist_ok=True)
    created = False
    try:
        with path.open("xb") as stream:
            created = True
            stream.write(protected)
    except Exception:
        if created:
            try:
                path.unlink()
            except OSError:
                pass
        raise


def _decode(raw):
    try:
        record = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("invalid credential record") from error
    if not isinstance(record, dict) or frozenset(record) != _FIELDS:
        raise ValueError("invalid credential record")
    _validate_record(record["account"], record["provider"], record["key"], record["actor"])
    return record


def load(root, account, provider):
    """Decrypt a credential after checking its account and provider binding."""
    _validate_account_provider(account, provider)
    record = _decode(_dpapi(_path(root, account).read_bytes(), False))
    if record["account"] != account or record["provider"] != provider:
        raise ValueError("credential binding mismatch")
    return record["key"], record["actor"]


def present(root, account):
    """Report whether the account's credential file is a regular file."""
    return _path(root, account).is_file()


def _object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def _read_request():
    stream = getattr(sys.stdin, "buffer", sys.stdin)
    raw = stream.read(_MAX_INPUT_BYTES + 1)
    if len(raw) > _MAX_INPUT_BYTES:
        raise ValueError("input too large")
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_object_pairs)


def main():
    if not _is_windows():
        return 1
    try:
        request = _read_request()
        if not isinstance(request, dict) or frozenset(request) != _FIELDS:
            raise ValueError("invalid request")
        save(
            Path.home() / ".pirten-codex" / "web",
            request["account"],
            request["provider"],
            request["key"],
            request["actor"],
        )
        return 0
    except Exception:
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
