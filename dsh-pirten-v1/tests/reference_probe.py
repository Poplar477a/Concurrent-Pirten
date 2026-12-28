"""Read numeric session evidence only. Executed via docker exec -i."""
import sys, json, subprocess
from pathlib import Path

def usage(file):
    calls = tools = users = 0
    current = peak = total = None
    with file.open(errors="replace") as stream:
        for line in stream:
            try:
                row = json.loads(line)
            except ValueError:
                continue
            data = row.get("payload") or {}
            if row.get("type") == "token_usage_record":
                calls += 1
                current = data.get("usage", {}).get("input_tokens")
                total = data.get("thread_token_usage", {}).get("input_tokens")
                if isinstance(current, int):
                    peak = max(peak or 0, current)
            if row.get("type") == "response_item":
                tools += data.get("type") in ("function_call","custom_tool_call")
                users += data.get("role") == "user"
    state = ("handoff" if calls >= 68 or (peak or 0) >= 180000 else
             "wrap" if calls >= 60 or (peak or 0) >= 160000 else
             "unknown" if not calls or current is None else "observed")
    return dict(calls=calls, tools=tools, userItems=users, lastInput=current,
                peakInput=peak, cumulativeInput=total, budget=state)


