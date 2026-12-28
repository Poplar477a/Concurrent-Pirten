"""Aggregate one Codex JSONL file without retaining messages or identifiers."""

import json
from pathlib import Path
import re
import shlex


_TOKEN = "token_usage_record"
_BAD_BYTES = re.compile(r"[\udc80-\udcff]")
_CALLS = ("function_call", "custom_tool_call")
_RESULTS = ("function_call_output", "custom_tool_call_output")
_INJECTED_PREFIXES = (
    "# AGENTS.md instructions", "<INSTRUCTIONS>", "<environment_context>",
    "<turn_aborted>", "<permissions instructions>", "<collaboration_mode>",
    "<skills_instructions>", "<subagent_notification>", "<system-reminder>",
)


def _object(text):
    try:
        value = json.loads(text)
    except (ValueError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def _record(line):
    """Return the envelope type, usable payload and a single line error flag."""
    # Reproduce the check_calls UTF-8 ignore policy and literal line filter.
    clean, errors = _BAD_BYTES.subn("", line)
    row = _object(clean)
    kind = row.get("type")
    if not isinstance(kind, str) or not kind:
        return None, {}, True
    if kind == _TOKEN and '"token_usage_record"' not in clean:
        return None, {}, True
    if errors:
        # Keep the raw count, but never join digits across a corrupt byte.
        row = _object(line)
        if row.get("type") != kind:
            return kind, {}, True
    payload = row.get("payload")
    if not isinstance(payload, dict) or not payload:
        return kind, {}, True
    return kind, payload, bool(errors)


def _input_tokens(stats):
    value = stats.get("input_tokens") if isinstance(stats, dict) else None
    return value if type(value) is int and value >= 0 else None


def _user_kind(content):
    """Classify by the first meaningful part, ignoring markers quoted later."""
    if isinstance(content, str):
        content = [{"text": content}]
    if isinstance(content, list):
        for part in content:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "input_image":
                return "input"
            text = part.get("text")
            if isinstance(text, str) and text.strip():
                return "injected" if text.lstrip().startswith(_INJECTED_PREFIXES) else "input"
    return None


def _test_argv(argv):
    if not argv:
        return False
    name = Path(argv[0]).name
    if name=="node" and "--test" in argv: return True
    if name in ("pytest", "py.test", "tox", "jest", "vitest"):
        return True
    if re.fullmatch(r"python(?:\d+(?:\.\d+)?)?", name):
        i = 1
        while i < len(argv) and argv[i] in ("-B", "-u", "-I", "-O", "-E", "-s"):
            i += 1
        return argv[i:i + 2] in (["-m", "pytest"], ["-m", "unittest"])
    if name in ("make", "go", "cargo"):
        return argv[1:2] == ["test"]
    if name in ("npm", "pnpm", "yarn"):
        return argv[1:2] == ["test"] or argv[1:3] == ["run", "test"]
    return False


def _test_command(command):
    """Look for common test runners in shell commands or argv, without execution."""
    if isinstance(command, list):
        if not command or not all(isinstance(arg, str) for arg in command):
            return False
        if (len(command) >= 3 and Path(command[0]).name in ("sh", "bash", "zsh")
                and command[1] in ("-c", "-lc")):
            command = command[2]
        else:
            return _test_argv(command)
    if not isinstance(command, str):
        return False

    separators = ";&|\n"
    words = shlex.shlex(command, posix=True, punctuation_chars=separators)
    words.whitespace = " \t\r"
    words.whitespace_split = True
    argv = []
    try:
        for word in words:
            if word and not word.strip(separators):
                if _test_argv(argv):
                    return True
                argv.clear()
            elif argv or not re.match(r"[a-zA-Z_]\w*=", word):
                argv.append(word)
    except ValueError:
        return False
    return _test_argv(argv)


def _test_attempt(item):
    if item.get("name") not in ("exec_command", "shell", "shell_command"):
        return False
    if item["type"] == "custom_tool_call":
        return _test_command(item.get("input"))
    args = item.get("arguments")
    if isinstance(args, str):
        args = _object(args)
    return isinstance(args, dict) and _test_command(args.get("cmd", args.get("command")))


def _budget(calls, peak, last, read_error):
    if calls >= 68 or (peak is not None and peak >= 180_000):
        return "handoff"
    if calls >= 60 or (peak is not None and peak >= 160_000):
        return "wrap"
    if read_error or last is None:
        return "unknown"
    return "observed"


def usage(path):
    """Return probe-compatible counters and review signals for one scan to EOF.

    lastInput and cumulativeInput refer to the last raw call, even if missing.
    peakInput uses only valid individual inputs. userItems includes injected
    items; unclassifiable user content contributes to neither subcount.
    malformedRecords counts affected lines once, including an incomplete tail.
    Re-scan after an append to include a completed tail. readError indicates
    that the file could not be opened or the scan failed before EOF.

    testEvidenceNeedsReview flags a possible invocation of a known test runner
    in a shell tool call, even before a result arrives. False means no match.
    Neither this hint nor below18NeedsReview establishes a passing result.
    """
    calls = tools = results = users = inputs = injected = malformed = 0
    first_call = last_call = None
    last = peak = total = None
    test_attempt = read_error = False
    try:
        with Path(path).open(encoding="utf-8", errors="surrogateescape") as stream:
            for line in stream:
                kind, data, bad = _record(line)
                if kind == _TOKEN:
                    calls += 1
                    stamp=_object(line).get("timestamp")
                    if isinstance(stamp,str) and re.fullmatch(r"[\dTZ:+.\-]{15,40}",stamp):
                        first_call=first_call or stamp
                        last_call=stamp
                    last = _input_tokens(data.get("usage"))
                    total = _input_tokens(data.get("thread_token_usage"))
                    if last is not None:
                        peak = last if peak is None else max(peak, last)
                    if last is None or ("thread_token_usage" in data and total is None):
                        bad = True
                elif kind == "response_item":
                    item = data.get("type")
                    if not isinstance(item, str) or not item:
                        bad = True
                    if item in _CALLS:
                        tools += 1
                        test_attempt = test_attempt or _test_attempt(data)
                    elif item in _RESULTS:
                        results += 1
                    if data.get("role") == "user":
                        users += 1
                        category = _user_kind(data.get("content"))
                        inputs += category == "input"
                        injected += category == "injected"
                        bad = bad or category is None
                malformed += bad
    except OSError:
        read_error = True

    return dict(
        calls=calls, firstCall=first_call, lastCall=last_call, tools=tools, userItems=users, lastInput=last,
        peakInput=peak, cumulativeInput=total, budget=_budget(calls, peak, last, read_error),
        toolResults=results, userInputs=inputs, injectedUserItems=injected,
        malformedRecords=malformed, readError=read_error,
        testEvidenceNeedsReview=test_attempt, below18NeedsReview=calls < 18,
    )
