"""Host-side 127.0.0.1-only reverse proxy with RAM-only API key injection.

Security guarantees:
- Binds strictly to 127.0.0.1 (rejects non-loopback bind addresses).
- Real API keys live exclusively in host process memory (read from env vars,
  never passed on CLI args, never written to disk, never exposed to containers).
- Rejects HTTP CONNECT, absolute-URI forward-proxy SSRF attempts, path traversal,
  disallowed HTTP methods, disallowed API paths, and oversized bodies.
- Enforces TLS certificate verification via ssl.create_default_context()
  (never verify=False).
- Scrubs real API keys from error messages and streamed response bodies.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
import signal
import ssl
import sys
import threading
import time
from typing import Mapping, Sequence
from urllib.parse import quote, urlsplit

LOGGER = logging.getLogger("pirten.host_key_proxy")

MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024  # 16 MiB hard cap
CONNECT_TIMEOUT_SECONDS = 30.0
READ_TIMEOUT_SECONDS = 600.0
STREAM_CHUNK_BYTES = 8192
SSE_MAX_LINE_BYTES = 256 * 1024

HOP_BY_HOP_AND_SENSITIVE_HEADERS = frozenset(
    {
        "host",
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "trailers",
        "transfer-encoding",
        "upgrade",
        "authorization",
        "x-api-key",
        "api-key",
        "x-forwarded-for",
        "x-forwarded-host",
        "x-forwarded-proto",
        "forwarded",
        "accept-encoding",
    }
)

RESPONSE_HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "trailers",
        "transfer-encoding",
        "upgrade",
    }
)

PIRTEN_ALLOWED_ROUTES: Mapping[str, frozenset[str]] = {
    "GET": frozenset({"/v1/models"}),
    "POST": frozenset(
        {
            "/v1/responses",
            "/v1/responses/compact",
            "/v1/responses/input_tokens",
            "/v1/chat/completions",
            "/v1/messages",
            "/v1/messages/count_tokens",
            "/v1/embeddings",
        }
    ),
}

TEST_API_ALLOWED_SUFFIXES: Mapping[str, frozenset[str]] = {
    "GET": frozenset({"/models"}),
    "POST": frozenset(
        {
            "/chat/completions",
            "/responses",
            "/embeddings",
            "/messages",
            "/messages/count_tokens",
        }
    ),
}


@dataclass(frozen=True)
class ProxyChannelConfig:
    """Configuration for a single 127.0.0.1 reverse-proxy listener."""

    name: str
    listen_host: str
    listen_port: int
    upstream_base_url: str
    api_key: str
    mode: str  # "pirten" | "test_api"
    allow_insecure_loopback_upstream: bool = False
    max_body_bytes: int = MAX_REQUEST_BODY_BYTES
    connect_timeout: float = CONNECT_TIMEOUT_SECONDS
    read_timeout: float = READ_TIMEOUT_SECONDS

    def validate(self) -> tuple[str, str, int, str]:
        """Validate config fail-closed and return (scheme, host, port, base_path)."""
        if self.listen_host != "127.0.0.1":
            raise ValueError(
                f"Refusing non-loopback listen host {self.listen_host!r}; must be 127.0.0.1"
            )
        if not (0 <= self.listen_port <= 65535):
            raise ValueError(f"Invalid listen port: {self.listen_port}")
        if not self.api_key or not self.api_key.strip():
            raise ValueError(f"Channel {self.name!r} requires a non-empty API key in host RAM")
        if self.mode not in {"pirten", "test_api"}:
            raise ValueError(f"Unsupported channel mode: {self.mode!r}")

        parsed = urlsplit(self.upstream_base_url.strip())
        scheme = parsed.scheme.lower()
        host = (parsed.hostname or "").strip()
        if not host:
            raise ValueError(f"Invalid upstream_base_url: {self.upstream_base_url!r}")
        if parsed.username or parsed.password:
            raise ValueError("Credentials in upstream URL are forbidden")
        if parsed.query or parsed.fragment:
            raise ValueError("Query/fragment in upstream base URL are forbidden")

        if scheme == "https":
            port = parsed.port or 443
        elif (
            scheme == "http"
            and self.allow_insecure_loopback_upstream
            and host in {"127.0.0.1", "localhost"}
        ):
            port = parsed.port or 80
        else:
            raise ValueError(
                f"Upstream must use https:// (got {scheme!r} for host {host!r})"
            )

        base_path = parsed.path.rstrip("/")
        return scheme, host, port, base_path


class SecretScrubber:
    """Streaming byte scrubber ensuring the host API key never echoes to clients."""

    def __init__(self, secret: str) -> None:
        raw = secret.encode("utf-8")
        encoded = quote(secret, safe="").encode("utf-8")
        candidates = {raw, encoded}
        self._needles: tuple[bytes, ...] = tuple(
            sorted((n for n in candidates if len(n) >= 4), key=len, reverse=True)
        )
        self._max_len = max((len(n) for n in self._needles), default=0)
        self._tail = b""

    def scrub_bytes(self, data: bytes) -> bytes:
        """Scrub a complete byte buffer."""
        out = data
        for needle in self._needles:
            if needle in out:
                out = out.replace(needle, b"[REDACTED_HOST_KEY]")
        return out

    def feed(self, chunk: bytes) -> bytes:
        """Scrub a streaming chunk while preserving boundary overlap safely."""
        if not self._needles or not chunk:
            return chunk
        buf = self.scrub_bytes(self._tail + chunk)
        hold = self._max_len - 1
        if len(buf) <= hold:
            self._tail = buf
            return b""
        emit, self._tail = buf[:-hold], buf[-hold:]
        return emit

    def flush(self) -> bytes:
        """Flush buffered tail bytes at end of stream."""
        out = self.scrub_bytes(self._tail)
        self._tail = b""
        return out


def validate_and_resolve_path(
    mode: str,
    method: str,
    raw_target: str,
    upstream_base_path: str,
) -> tuple[int, str]:
    """Validate request target and map to upstream path.

    Returns (0, resolved_path) on success or (http_status, reason) on rejection.
    """
    method_u = method.upper()
    if method_u not in {"GET", "POST"}:
        return 405, f"Method {method_u} is not allowed"

    if not raw_target or not raw_target.startswith("/") or raw_target.startswith("//"):
        return 403, "Absolute-URI or proxy-form requests are forbidden"

    if any(ch in raw_target for ch in ("\r", "\n", "\x00", "\\")):
        return 400, "Illegal control characters in request target"

    lowered = raw_target.lower()
    if ".." in raw_target or "%2e" in lowered or "%2f" in lowered or "%5c" in lowered:
        return 403, "Path traversal sequences are forbidden"

    parsed = urlsplit(raw_target)
    if parsed.scheme or parsed.netloc:
        return 403, "Cross-origin proxy requests are forbidden"

    path = parsed.path.rstrip("/") or "/"
    query = parsed.query

    if mode == "pirten":
        allowed = PIRTEN_ALLOWED_ROUTES.get(method_u, frozenset())
        if path not in allowed:
            return 403, f"Path {path!r} is not on the Pirten allowlist"
        if upstream_base_path.endswith("/v1") and path.startswith("/v1/"):
            resolved = f"{upstream_base_path}{path[3:]}"
        else:
            resolved = f"{upstream_base_path}{path}"
    else:
        suffix = path[3:] if path.startswith("/v1/") else path
        allowed = TEST_API_ALLOWED_SUFFIXES.get(method_u, frozenset())
        if suffix not in allowed:
            return 403, f"Path {path!r} is not on the test API allowlist"
        resolved = f"{upstream_base_path}{suffix}"

    if query:
        if method_u == "POST":
            # Claude Code appends ?beta=true on /v1/messages and /v1/messages/count_tokens
            if not (path in {"/v1/messages", "/v1/messages/count_tokens"} and query == "beta=true"):
                return 403, "Query parameters are forbidden on POST requests"
        elif method_u != "GET":
            return 403, "Query parameters are forbidden on this method"
        resolved = f"{resolved}?{query}"

    return 0, resolved


def _read_request_body(
    handler: BaseHTTPRequestHandler,
    max_bytes: int,
) -> tuple[int, bytes | str]:
    """Read Content-Length or Transfer-Encoding: chunked body with hard size cap."""
    transfer_encoding = (handler.headers.get("Transfer-Encoding") or "").lower()
    if "chunked" in transfer_encoding:
        chunks: list[bytes] = []
        total = 0
        while True:
            size_line = handler.rfile.readline(1024)
            if not size_line:
                return 400, "Truncated chunked body"
            semi = size_line.split(b";", 1)[0].strip()
            try:
                chunk_size = int(semi, 16)
            except ValueError:
                return 400, "Invalid chunk size"
            if chunk_size < 0:
                return 400, "Negative chunk size"
            if chunk_size == 0:
                while True:
                    trailer = handler.rfile.readline(1024)
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                break
            total += chunk_size
            if total > max_bytes:
                return 413, "Request body exceeds maximum allowed size"
            data = handler.rfile.read(chunk_size)
            if len(data) != chunk_size:
                return 400, "Truncated chunk payload"
            crlf = handler.rfile.read(2)
            if crlf not in (b"\r\n", b"\n"):
                return 400, "Malformed chunk framing"
            chunks.append(data)
        return 0, b"".join(chunks)

    raw_length = handler.headers.get("Content-Length")
    if raw_length is None:
        return 0, b""
    try:
        length = int(raw_length.strip())
    except ValueError:
        return 400, "Invalid Content-Length header"
    if length < 0:
        return 400, "Negative Content-Length header"
    if length > max_bytes:
        return 413, "Request body exceeds maximum allowed size"
    if length == 0:
        return 0, b""
    body = handler.rfile.read(length)
    if len(body) != length:
        return 400, "Truncated request body"
    return 0, body


def build_proxy_server(config: ProxyChannelConfig) -> ThreadingHTTPServer:
    """Create a 127.0.0.1-bound ThreadingHTTPServer for the validated channel."""
    scheme, up_host, up_port, up_base_path = config.validate()
    ssl_context = ssl.create_default_context() if scheme == "https" else None
    host_header = (
        up_host
        if (scheme == "https" and up_port == 443) or (scheme == "http" and up_port == 80)
        else f"{up_host}:{up_port}"
    )

    class ChannelHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            # Silence default BaseHTTPRequestHandler stderr spam; we emit audited logs.
            return

        def _send_json_error(self, status: int, message: str) -> None:
            scrubber = SecretScrubber(config.api_key)
            safe_msg = scrubber.scrub_bytes(message.encode("utf-8", errors="replace")).decode(
                "utf-8", errors="replace"
            )
            payload = json.dumps({"error": safe_msg, "proxy": config.name}).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(payload)
            self.wfile.flush()

        def _handle_request(self, method: str) -> None:
            started = time.monotonic()
            if method == "GET" and self.path == "/healthz":
                payload = json.dumps(
                    {"status": "ok", "proxy": config.name, "key_loaded": True}
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(payload)
                self.wfile.flush()
                return

            err_code, target_or_msg = validate_and_resolve_path(
                config.mode, method, self.path, up_base_path
            )
            if err_code != 0:
                LOGGER.warning(
                    "proxy=%s rejected method=%s path=%r status=%d reason=%s",
                    config.name,
                    method,
                    self.path,
                    err_code,
                    target_or_msg,
                )
                self._send_json_error(err_code, target_or_msg)
                return

            body_err, body_or_msg = _read_request_body(self, config.max_body_bytes)
            if body_err != 0:
                assert isinstance(body_or_msg, str)
                LOGGER.warning(
                    "proxy=%s body_error method=%s status=%d reason=%s",
                    config.name,
                    method,
                    body_err,
                    body_or_msg,
                )
                self._send_json_error(body_err, body_or_msg)
                return
            assert isinstance(body_or_msg, bytes)
            body = body_or_msg

            # Preserve safe non-auth client headers, strip client placeholder credentials.
            out_headers: dict[str, str] = {"Host": host_header}
            saw_x_api_key = False
            saw_auth = False
            for key, value in self.headers.items():
                lk = key.lower()
                if lk == "x-api-key":
                    saw_x_api_key = True
                    continue
                if lk == "authorization":
                    saw_auth = True
                    continue
                if lk in HOP_BY_HOP_AND_SENSITIVE_HEADERS or lk == "content-length":
                    continue
                if "\r" in value or "\n" in value:
                    continue
                if lk == "user-agent" and value.lower().startswith("python-urllib/"):
                    out_headers["User-Agent"] = "document-parser-local-proxy/1.0"
                    continue
                out_headers[key] = value

            if not any(k.lower() == "user-agent" for k in out_headers):
                out_headers["User-Agent"] = "document-parser-local-proxy/1.0"
            # Force uncompressed UTF-8 upstream so SSE line framing and SecretScrubber work cleanly
            out_headers["Accept-Encoding"] = "identity"

            # Inject real host-RAM API key strictly on host side.
            if saw_x_api_key:
                out_headers["x-api-key"] = config.api_key
                if saw_auth:
                    out_headers["Authorization"] = f"Bearer {config.api_key}"
            else:
                out_headers["Authorization"] = f"Bearer {config.api_key}"

            if method == "POST" or body:
                out_headers["Content-Length"] = str(len(body))
            out_headers["Connection"] = "close"

            conn: http.client.HTTPConnection | None = None
            headers_sent = False
            try:
                if scheme == "https":
                    assert ssl_context is not None
                    conn = http.client.HTTPSConnection(
                        up_host,
                        up_port,
                        timeout=config.connect_timeout,
                        context=ssl_context,
                    )
                else:
                    conn = http.client.HTTPConnection(
                        up_host,
                        up_port,
                        timeout=config.connect_timeout,
                    )
                conn.connect()
                if conn.sock is not None:
                    conn.sock.settimeout(config.read_timeout)
                conn.request(method, target_or_msg, body=body if body else None, headers=out_headers)
                resp = conn.getresponse()

                content_type = (resp.getheader("Content-Type") or "").lower()
                is_sse = "text/event-stream" in content_type
                is_stream = is_sse or resp.chunked
                scrubber = SecretScrubber(config.api_key)

                if is_stream:
                    self.send_response(resp.status, resp.reason)
                    for h_key, h_val in resp.getheaders():
                        lh = h_key.lower()
                        if lh in RESPONSE_HOP_BY_HOP_HEADERS or lh == "content-length":
                            continue
                        self.send_header(h_key, h_val)
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    headers_sent = True

                    if is_sse:
                        # Stream line-by-line with ZERO 8KB buffering and ZERO tail hold-back.
                        while True:
                            raw_line = resp.readline(SSE_MAX_LINE_BYTES)
                            if not raw_line:
                                break
                            safe_line = scrubber.scrub_bytes(raw_line)
                            if safe_line:
                                self.wfile.write(f"{len(safe_line):x}\r\n".encode("ascii"))
                                self.wfile.write(safe_line)
                                self.wfile.write(b"\r\n")
                                self.wfile.flush()
                    else:
                        # Non-SSE chunked stream: use read1() so chunks flush immediately.
                        while True:
                            raw_chunk = resp.read1(STREAM_CHUNK_BYTES)
                            if not raw_chunk:
                                break
                            safe_chunk = scrubber.feed(raw_chunk)
                            if safe_chunk:
                                self.wfile.write(f"{len(safe_chunk):x}\r\n".encode("ascii"))
                                self.wfile.write(safe_chunk)
                                self.wfile.write(b"\r\n")
                                self.wfile.flush()
                        tail = scrubber.flush()
                        if tail:
                            self.wfile.write(f"{len(tail):x}\r\n".encode("ascii"))
                            self.wfile.write(tail)
                            self.wfile.write(b"\r\n")

                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                else:
                    raw_body = resp.read()
                    safe_body = scrubber.scrub_bytes(raw_body)
                    self.send_response(resp.status, resp.reason)
                    for h_key, h_val in resp.getheaders():
                        lh = h_key.lower()
                        if lh in RESPONSE_HOP_BY_HOP_HEADERS or lh == "content-length":
                            continue
                        self.send_header(h_key, h_val)
                    self.send_header("Content-Length", str(len(safe_body)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    headers_sent = True
                    self.wfile.write(safe_body)
                    self.wfile.flush()

                elapsed_ms = int((time.monotonic() - started) * 1000)
                LOGGER.info(
                    "proxy=%s method=%s path=%s status=%d duration_ms=%d stream=%s",
                    config.name,
                    method,
                    target_or_msg.split("?", 1)[0],
                    resp.status,
                    elapsed_ms,
                    is_stream,
                )
            except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError) as exc:
                LOGGER.info(
                    "proxy=%s client_or_peer_closed headers_sent=%s type=%s",
                    config.name,
                    headers_sent,
                    type(exc).__name__,
                )
                if not headers_sent:
                    try:
                        self._send_json_error(502, f"Upstream connection closed: {type(exc).__name__}")
                    except OSError:
                        pass
            except (http.client.HTTPException, OSError, ssl.SSLError) as exc:
                LOGGER.error(
                    "proxy=%s upstream_error headers_sent=%s type=%s",
                    config.name,
                    headers_sent,
                    type(exc).__name__,
                )
                if not headers_sent:
                    try:
                        self._send_json_error(502, f"Upstream connection failed: {type(exc).__name__}")
                    except OSError:
                        pass
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except OSError:
                        pass

        def do_GET(self) -> None:  # noqa: N802
            self._handle_request("GET")

        def do_POST(self) -> None:  # noqa: N802
            self._handle_request("POST")

        def do_CONNECT(self) -> None:  # noqa: N802
            LOGGER.warning("proxy=%s blocked CONNECT attempt target=%r", config.name, self.path)
            self._send_json_error(405, "HTTP CONNECT tunneling is strictly forbidden")

        def do_PUT(self) -> None:  # noqa: N802
            self._send_json_error(405, "PUT is not allowed")

        def do_DELETE(self) -> None:  # noqa: N802
            self._send_json_error(405, "DELETE is not allowed")

        def do_PATCH(self) -> None:  # noqa: N802
            self._send_json_error(405, "PATCH is not allowed")

        def do_HEAD(self) -> None:  # noqa: N802
            self._send_json_error(405, "HEAD is not allowed")

        def do_OPTIONS(self) -> None:  # noqa: N802
            self._send_json_error(405, "OPTIONS is not allowed")

    server = ThreadingHTTPServer((config.listen_host, config.listen_port), ChannelHandler)
    server.daemon_threads = True
    return server


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint launching configured 127.0.0.1 key-injecting proxy listeners."""
    parser = argparse.ArgumentParser(
        description="Host-side 127.0.0.1 RAM-only API key injecting reverse proxy"
    )
    parser.add_argument("--pirten-port", type=int, default=0)
    parser.add_argument("--pirten-upstream", default="https://free.pirten.com")
    parser.add_argument("--pirten-key-env", default="PIRTEN_HOST_API_KEY")
    parser.add_argument("--test-port", type=int, default=0)
    parser.add_argument("--test-upstream", default="")
    parser.add_argument("--test-key-env", default="TEST_HOST_API_KEY")
    parser.add_argument("--allow-insecure-loopback-upstream", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )

    configs: list[ProxyChannelConfig] = []
    if args.pirten_port > 0:
        pirten_key = (os.environ.get(args.pirten_key_env) or "").strip()
        if not pirten_key:
            LOGGER.error("Missing host key env var %s for Pirten proxy", args.pirten_key_env)
            return 2
        configs.append(
            ProxyChannelConfig(
                name="pirten",
                listen_host="127.0.0.1",
                listen_port=args.pirten_port,
                upstream_base_url=args.pirten_upstream,
                api_key=pirten_key,
                mode="pirten",
                allow_insecure_loopback_upstream=args.allow_insecure_loopback_upstream,
            )
        )
        # Clear from process env after capturing into private config object
        os.environ.pop(args.pirten_key_env, None)

    if args.test_port > 0:
        test_key = (os.environ.get(args.test_key_env) or "").strip()
        if not test_key or not args.test_upstream.strip():
            LOGGER.error(
                "Test API proxy requires both --test-upstream and host key env %s",
                args.test_key_env,
            )
            return 2
        configs.append(
            ProxyChannelConfig(
                name="test_api",
                listen_host="127.0.0.1",
                listen_port=args.test_port,
                upstream_base_url=args.test_upstream,
                api_key=test_key,
                mode="test_api",
                allow_insecure_loopback_upstream=args.allow_insecure_loopback_upstream,
            )
        )
        os.environ.pop(args.test_key_env, None)

    if not configs:
        LOGGER.error("No proxy channels configured; pass --pirten-port and/or --test-port")
        return 2

    servers: list[ThreadingHTTPServer] = []
    threads: list[threading.Thread] = []
    stop_event = threading.Event()

    def _request_stop(*_unused: object) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _request_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _request_stop)

    try:
        for cfg in configs:
            srv = build_proxy_server(cfg)
            servers.append(srv)
            t = threading.Thread(target=srv.serve_forever, name=f"proxy-{cfg.name}", daemon=True)
            t.start()
            threads.append(t)
            LOGGER.info(
                "Listening strictly on 127.0.0.1:%d -> %s (channel=%s)",
                cfg.listen_port,
                cfg.upstream_base_url,
                cfg.name,
            )

        while not stop_event.is_set():
            stop_event.wait(0.5)
    finally:
        for srv in servers:
            try:
                srv.shutdown()
                srv.server_close()
            except OSError:
                pass
        for t in threads:
            t.join(timeout=2.0)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
