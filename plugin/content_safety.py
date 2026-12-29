"""Check a candidate file locally. Findings contain rule names and line numbers only."""
import json
import os
from pathlib import Path
import re
import stat
import sys

RULES = [
    ('provider_token', rb'(?i)\b(?:sk-|ghp_|github_pat_|AKIA|AIza)[\w-]{10,}'),
    ('authorization_literal', rb'(?i)bearer\s+[\w.+/-]{14,}'),
    ('private_key', rb'-----BEGIN [A-Z ]*PRIVATE KEY-----'),
    ('url_credentials', rb'https?://[^/\s]+:[^/\s]+@'),
    ('credential_assignment', rb'''(?i)(?:api[_-]?key|password|client_secret|access_token)\s*[:=]\s*['"][^'"]{9,}'''),
]
PATTERNS = [(name, re.compile(pattern, re.I)) for name, pattern in RULES]
SECRET = re.compile(b'|'.join(b'(?P<' + name.encode() + b'>' + re.sub(rb'^\(\?i\)', b'', pattern) + b')'
                            for name, pattern in RULES), re.I)
# Tool results also cover the existing DSH audit families. Keep the Codex source
# and patch acceptance expression stable while protecting streamed worker output.
OUTPUT_PATTERNS = PATTERNS + [
    ('provider_token', re.compile(rb'(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})')),
    ('jwt', re.compile(rb'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}')),
    ('credential_assignment', re.compile(rb'''(?i)\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd)\b\s*[:=]\s*['"]?[A-Za-z0-9_./+=-]{12,}['"]?''')),
    ('authorization_literal', re.compile(rb'''(?i)\bauthorization\b\s*[:=]\s*['"]?(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}''')),
    ('signed_url', re.compile(rb'(?i)[?&](?:sig|signature|token|access_token|api_key)=[A-Za-z0-9%._-]{16,}')),
]


def findings(data):
    output = []
    for name, pattern in PATTERNS:
        for match in pattern.finditer(data):
            output.append(dict(rule=name, line=data.count(b'\n', 0, match.start()) + 1))
            if len(output) == 16:
                return output
    return output


def inspect_file(path):
    path = Path(path).absolute()
    if path.resolve() != path:
        raise ValueError('UNSAFE_FILE')
    with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)), 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4194304:
            raise ValueError('UNSAFE_FILE')
        data = stream.read(4194305)
        if len(data) != info.st_size:
            raise ValueError('FILE_CHANGED')
    rows = findings(data)
    return dict(ok=not rows, findings=rows, limit=16)


def response_rules(value, depth=0):
    if depth > 32:
        raise ValueError('RESPONSE_DEPTH')
    if isinstance(value, str):
        raw=value.encode('utf8')
        return {name for name,pattern in OUTPUT_PATTERNS if pattern.search(raw)}
    if isinstance(value, dict):
        return set().union(*(response_rules(item, depth+1) for pair in value.items() for item in pair))
    if isinstance(value, list):
        return set().union(*(response_rules(item, depth+1) for item in value))
    return set()


def tool_result_hook(stream):
    # A blocked PostToolUse result is replaced by a safe notice before the next request.
    # This hook is provisioned only in dedicated worker CODEX_HOME directories.
    try:
        raw=stream.read(4194305)
        if len(raw)>4194304:
            raise ValueError('RESPONSE_SIZE')
        event=json.loads(raw)
        if not isinstance(event,dict) or event.get('hook_event_name')!='PostToolUse' or 'tool_response' not in event:
            raise ValueError('HOOK_INPUT')
        rules=sorted(response_rules(event['tool_response']))
        if not rules:
            return None
        reason='ISOLATED_CONTENT_REVIEW '+','.join(rules)+'. 工具结果已在隔离区拦截，请缩小读取范围，示例使用 REDACTED 后继续，不要重复输出原文。'
    except (ValueError,UnicodeError,TypeError,RecursionError):
        reason='ISOLATED_CONTENT_REVIEW 工具结果无法安全检查，已拦截。请缩小输出后继续。'
    return dict(decision='block',reason=reason)


if __name__ == '__main__':
    if sys.argv[1:]==['hook']:
        result=tool_result_hook(sys.stdin.buffer)
        if result is not None:
            print(json.dumps(result,ensure_ascii=False))
        sys.exit(0)
    try:
        if len(sys.argv) != 2:
            raise ValueError('ONE_FILE_REQUIRED')
        result = inspect_file(sys.argv[1])
    except (OSError, ValueError) as error:
        result = dict(ok=False, error=str(error) if isinstance(error, ValueError) else 'FILE_UNAVAILABLE')
    print(json.dumps(result))
    sys.exit(0 if result['ok'] else 2)
