"""Classify CLI provider failures without exposing messages or request contents."""
import json
import os
from pathlib import Path
import re
import stat
import time

RETRY_LIMIT = 5
RETRY_STATES = {'running', 'waiting', 'retrying', 'succeeded', 'recovered', 'exhausted', 'stopped'}


def valid_retry(row):
    return (isinstance(row, dict)
            and set(row) == {'attempts', 'limit', 'state', 'error', 'status', 'nextRetryAt'}
            and type(row['attempts']) is int and 0 <= row['attempts'] <= RETRY_LIMIT
            and type(row['limit']) is int and row['limit'] == RETRY_LIMIT
            and isinstance(row['state'], str) and row['state'] in RETRY_STATES
            and (row['error'] is None or isinstance(row['error'], str)
                 and (row['error'] in CODES | {'NO_NEW_USAGE'} or re.fullmatch(r'HTTP_[45][0-9]{2}|CODEX_EXIT_(?:[0-9]{1,3}|UNKNOWN)', row['error']) is not None))
            and (row['status'] is None or type(row['status']) is int and 400 <= row['status'] <= 599)
            and type(row['nextRetryAt']) is int and 0 <= row['nextRetryAt'] <= 8640000000000000)


class RetryPolicy:
    """One shared retry budget. Count a retry only after its process starts."""
    def __init__(self):
        self.row = dict(attempts=0, limit=RETRY_LIMIT, state='running',
                        error=None, status=None, nextRetryAt=0)

    def observe(self, home, checkpoint, tail):
        # Refusals can precede session creation, usage and the eligibility checks.
        delays = []
        row = select_failure(terminal_error(home, checkpoint, delays), classify_stderr(tail))
        if row:
            self.row.update(error=row['code'], status=row['status'])
        delay = retry_after(tail)
        if delay is not None:
            delays.append(delay)
        return row, max(delays, default=None)

    def failure(self, code, status=None, retry_after=None):
        if not isinstance(code, str) or not re.fullmatch(r'[A-Z][A-Z_0-9]{1,63}', code):
            code = 'CODEX_EXIT_UNKNOWN'
        self.row.update(error=code, status=status if type(status) is int and 400 <= status <= 599 else None)
        if code not in TRANSIENT or status is not None and status not in RETRY_HTTP:
            self.row.update(state='stopped', nextRetryAt=0)
            return False
        if self.row['attempts'] >= RETRY_LIMIT:
            self.row.update(state='exhausted', nextRetryAt=0)
            return False
        delay = 2 ** self.row['attempts']
        if type(retry_after) is int and retry_after >= 0:
            delay = max(delay, retry_after)
        self.row.update(state='waiting', nextRetryAt=int(time.time()*1000)+delay*1000)
        return True

    def started(self):
        if self.row['state'] != 'waiting' or self.row['attempts'] >= RETRY_LIMIT:
            raise ValueError('RETRY_STATE')
        self.row.update(attempts=self.row['attempts']+1, state='retrying', nextRetryAt=0)

    def finish(self, success):
        self.row.update(state=('recovered' if self.row['attempts'] else 'succeeded') if success
                        else ('exhausted' if self.row['state']=='exhausted' else 'stopped'), nextRetryAt=0)

    def snapshot(self):
        return dict(self.row)


def retry_after(tail):
    """Read a bounded numeric server delay without exposing the error text."""
    found = re.findall(rb'retry[-_ ]after[\"\']?\s*[:=]\s*[\"\']?(\d{1,8})\b', tail[-262144:].lower())
    return int(found[-1]) if found else None


def resume_identity(home, work):
    try:
        path = ledger_file(home)
        if path is None:
            return None
        with path.open('rb') as stream:
            line = stream.readline(262145)
        if len(line) > 262144 or not line.endswith(b'\n'):
            return None
        row = json.loads(line)
        meta = row.get('payload') or {}
        sid = meta.get('id')
        if (row.get('type') == 'session_meta' and meta.get('cwd') == str(work)
                and isinstance(sid, str) and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', sid)
                and path.name.endswith('-'+sid+'.jsonl')):
            return sid
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    return None


def resume_command(command, sid):
    # Retain the original execution flags and output path, with one explicit session.
    before, after = [], []
    target = before
    for value in command[2:]:
        if value == 'resume':
            target = after
        elif value not in ('--no-subagents', '--trust', '-', sid):
            target.append(value)
    return [*command[:2], '-c', 'features.multi_agent=false', '--dangerously-bypass-hook-trust',
            *before, 'resume', *after, sid, '-']


def read_retry(path):
    try:
        path = Path(path)
        if path.resolve() != path:
            return None
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 4096:
                return None
            row = json.loads(stream.read(4097))
        return row if valid_retry(row) else None
    except (OSError, ValueError, TypeError, RuntimeError):
        return None


def rules_fingerprint(paths):
    import hashlib
    digest = hashlib.sha256()
    try:
        for path in paths:
            path = Path(path)
            if path.resolve() != path:
                return None
            flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
            with os.fdopen(os.open(path, flags), 'rb') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 1048576:
                    return None
                body = stream.read(1048577)
                if len(body) != info.st_size:
                    return None
            digest.update(hashlib.sha256(body).digest())
        return digest.digest()
    except (OSError, ValueError, TypeError, RuntimeError):
        return None

LIMIT = 262144
RETRY_HTTP = (408, 500, 502, 503, 504)
TRANSIENT = {'STREAM_DECODE', 'STREAM_SEND', 'STREAM_DISCONNECTED', 'NETWORK_DNS', 'NETWORK_CONNECT',
             *('HTTP_' + str(n) for n in RETRY_HTTP)}
CODES = TRANSIENT | {'UPSTREAM_CREDENTIAL_REJECTED', 'RATE_LIMIT', 'AUTH_DENIED', 'NETWORK_TLS',
                     'AUTO_REVIEW_DENIED', 'REVIEW_REQUIRED', 'SESSION_LIMIT', 'HISTORY_INVALID', 'MODEL_MISMATCH'}


def select_failure(primary, fallback):
    # A generic terminal error must not hide a more specific refusal on stderr.
    def priority(row):
        code = row['code']
        if code == 'RATE_LIMIT': return 4
        if code in TRANSIENT: return 0
        if code.startswith('HTTP_'): return 1
        return 2 if code == 'AUTH_DENIED' else 3
    return max((r for r in (primary, fallback) if r), key=priority, default=None)


def message_failure(value, source):
    if isinstance(value, dict):
        try:
            text = json.dumps(value, ensure_ascii=False)[:LIMIT]
        except (ValueError, TypeError, RecursionError):
            return None
    elif isinstance(value, str):
        text = value[:LIMIT]
    else:
        return None
    folded = text.casefold()
    statuses = re.findall(r'(?:\bhttp(?:/[0-9.]+)?|\bstatus(?: code)?[\"\']?|^error:)\s*[:=]?\s*([45][0-9]{2})\b', folded)
    status = int(statuses[-1]) if statuses else None
    # CLI terminal errors can wrap the provider JSON inside a message string.
    node = value
    for _ in range(5):
        if isinstance(node, str):
            try:
                node = json.loads(node[:LIMIT])
            except (ValueError, RecursionError):
                break
        elif isinstance(node, dict):
            number = node.get('status')
            if type(number) is int and 400 <= number <= 599:
                status = number
            node = node.get('message', node.get('error'))
        else:
            break
    if status == 429 or '频率或额度限制' in text or 'rate_limit_exceeded' in folded or 'too many requests' in folded:
        code, status = 'RATE_LIMIT', 429
    elif 'codex-auto-review' in folded or 'codex 自动审批' in folded:
        code = 'AUTO_REVIEW_DENIED'
    elif any(x in folded for x in ('暂挂', '待核实', '需要人工复核', '要求人工复核', 'review_required', 'review required')):
        code = 'REVIEW_REQUIRED'
    elif any(x in folded for x in ('会话上限', '会话调用上限', 'session_limit_exceeded', 'context_length_exceeded')):
        code = 'SESSION_LIMIT'
    elif any(x in folded for x in ('推理缺失', '推理密文缺失', '上下文接续失败', '历史已被改写')):
        code = 'HISTORY_INVALID'
    elif '模型不一致' in text or '会话中途切换模型' in text or 'model_mismatch' in folded:
        code = 'MODEL_MISMATCH'
    elif status in (401, 403):
        code = 'AUTH_DENIED'
    elif ('密钥前置拦截' in text or ('疑似真实密钥' in text or '疑似真实凭据' in text) and ('拦截' in text or '拒绝' in text)
          or 'credential' in folded and any(x in folded for x in ('credential_filter', 'credentials detected', 'credential detected'))):
        code = 'UPSTREAM_CREDENTIAL_REJECTED'
    elif status:
        code = 'HTTP_' + str(status)
    else:
        pairs = [('decoding response body', 'STREAM_DECODE'),
                 ('failed to lookup address', 'NETWORK_DNS'), ('dns error', 'NETWORK_DNS'),
                 ('name or service not known', 'NETWORK_DNS'), ('certificate', 'NETWORK_TLS'),
                 ('tls', 'NETWORK_TLS'), ('connection refused', 'NETWORK_CONNECT'),
                 ('network is unreachable', 'NETWORK_CONNECT'), ('error sending request', 'STREAM_SEND'),
                 ('stream disconnected before completion', 'STREAM_DISCONNECTED')]
        code = next((code for needle, code in pairs if needle in folded), None)
    return dict(code=code, status=status, source=source, retryable=False) if code else None


def classify_stderr(tail):
    result = None
    for line in tail[-LIMIT:].splitlines():
        line = re.sub(rb'\x1b\[[0-9;]*m', b'', line).strip()
        if not line.lower().startswith((b'error:', b'warning:', b'reconnecting')):
            continue
        row = message_failure(line.decode('utf8', 'replace'), 'stderr')
        if row:
            result = select_failure(row, result)
        if row and row['code'] == 'RATE_LIMIT':
            return row
    return result


def ledger_file(home):
    paths = (Path(home)/'sessions').rglob('*.jsonl')
    path = next(paths, None)
    if path is None or next(paths, None) is not None or path.resolve() != path:
        return None
    info = path.stat()
    return path if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 else None


def terminal_checkpoint(home):
    try:
        path = ledger_file(home)
        if path is not None:
            info = path.stat()
            return str(path), info.st_dev, info.st_ino, info.st_size
    except (OSError, ValueError, RuntimeError):
        pass
    return None


def terminal_error(home, checkpoint=None, delays=None):
    # Only inspect this turn's terminal event. Never classify tool output or an older turn.
    try:
        path = ledger_file(home)
        if path is None:
            return None
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                return None
            start = 0
            if checkpoint is not None:
                if checkpoint[:3] != (str(path), info.st_dev, info.st_ino) or checkpoint[3] > info.st_size:
                    return None
                start = checkpoint[3]
            offset = max(start, info.st_size - LIMIT)
            stream.seek(offset)
            if offset > start:
                stream.readline(LIMIT + 1)
            result = None
            # Bound the read to the observed file size even if the CLI appends.
            remaining = max(0, info.st_size - stream.tell())
            for line in stream.read(min(remaining, LIMIT)).splitlines(keepends=True):
                if not line.endswith(b'\n') or len(line) > LIMIT:
                    continue
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if not isinstance(row, dict) or row.get('type') != 'event_msg':
                    continue
                payload = row.get('payload')
                if not isinstance(payload, dict):
                    continue
                if payload.get('type') == 'task_started':
                    result = None
                    if delays is not None: delays.clear()
                elif payload.get('type') == 'task_complete':
                    error = payload.get('error')
                    result = message_failure(error, 'task_complete')
                    if delays is not None:
                        delay = retry_after((error if isinstance(error, str) else json.dumps(error)).encode()) if result else None
                        delays[:] = [delay] if delay is not None else []
            return result
    except (OSError, ValueError, TypeError, RuntimeError, RecursionError):
        return None


def valid_failure(row):
    return (isinstance(row, dict) and set(row) == {'code', 'status', 'source', 'retryable'}
            and isinstance(row['code'], str)
            and (row['code'] in CODES or re.fullmatch(r'HTTP_[45][0-9]{2}', row['code']))
            and (row['status'] is None or type(row['status']) is int and 400 <= row['status'] <= 599)
            and row['source'] in ('stderr', 'task_complete') and row['retryable'] is False)
