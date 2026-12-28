#!/usr/bin/env python3
"""Deterministic API call counter for the active Codex CLI session."""
from __future__ import annotations

import glob
import json
import os
import sys
from pathlib import Path


def main() -> int:
    codex_home = os.environ.get("CODEX_HOME")
    if not codex_home:
        slot = os.environ.get("PIRTEN_SLOT", "").strip()
        home = os.environ.get("HOME", "/root")
        codex_home = f"{home}/.codex-wt/{slot}" if slot else f"{home}/.codex"
    sdir = Path(codex_home) / "sessions"
    files = sorted(sdir.rglob("*.jsonl"), key=lambda f: f.stat().st_mtime, reverse=True) if sdir.is_dir() else []
    if not files:
        print("API_CALLS=0/100 STATUS=OK")
        return 0
    latest = files[0]
    api_calls = 0
    with latest.open("r", encoding="utf-8", errors="ignore") as fh:
        for line in fh:
            if '"token_usage_record"' in line:
                try:
                    if json.loads(line).get("type") == "token_usage_record":
                        api_calls += 1
                except Exception:
                    pass
    if api_calls >= 75:
        status = "HANDOFF_NOW"
    elif api_calls >= 65:
        status = "WRAP_UP_SOON"
    else:
        status = "OK"
    print(f"API_CALLS={api_calls}/100 STATUS={status} SESSION={latest.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
