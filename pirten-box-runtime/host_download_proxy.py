"""Host-side 127.0.0.1-only download proxy for air-gapped sandboxes.

Security guarantees:
- Completely separate host process from host_key_proxy.py; holds ZERO API keys
  (explicitly scrubs any inherited API key env vars on startup).
- Binds strictly to 127.0.0.1 (rejects non-loopback bind addresses).
- Fail-closed domain allowlist: rejects all unlisted domains with HTTP 403.
- Strict Anti-SSRF & Anti-DNS-Rebinding: rejects IP literals, localhost, private,
  loopback, link-local, multicast, and reserved IPs; connects directly to the
  validated resolved public IP (with TLS SNI & strict certificate verification).
- Supports two download interfaces on 127.0.0.1:<port>:
  1. Standard HTTP_PROXY / HTTPS_PROXY (CONNECT :443 only for allowlisted domains,
     enforcing a strict per-connection outbound upload cap of 64 KiB and session
     upload cap of 4 MiB to physically block source-code exfiltration, while
     allowing up to 2 GiB inbound downloads).
  2. Strict read-only GET/HEAD /fetch?url=https://... endpoint (zero POST/PUT,
     re-validating allowlist & public IP on every redirect hop).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import logging
import os
import re
import signal
import socket
import ssl
import threading
import time
from typing import Sequence
from urllib.parse import parse_qs, urljoin, urlsplit

LOGGER = logging.getLogger("pirten.host_download_proxy")

SENSITIVE_ENV_VARS_TO_SCRUB: tuple[str, ...] = (
    "PIRTEN_API_KEY",
    "PIRTEN_HOST_API_KEY",
    "COMMANDCODE_API_KEY",
    "DEEPSEEK_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENCODE_API_KEY",
    "LLM_API_KEY",
    "TEST_API_KEY",
    "TEST_HOST_API_KEY",
    "QDRANT_API_KEY",
)

PRESET_EXACT_DOMAINS: dict[str, frozenset[str]] = {
    "packages": frozenset(
        {
            "pypi.org",
            "files.pythonhosted.org",
            "pypi.tuna.tsinghua.edu.cn",
            "registry.npmjs.org",
            "deb.debian.org",
            "security.debian.org",
        }
    ),
    "models": frozenset(
        {
            "huggingface.co",
            "cdn-lfs.huggingface.co",
            "cdn-lfs-us-1.huggingface.co",
            "cdn-lfs-eu-1.huggingface.co",
            "cas-bridge.xethub.hf.co",
            "hf-mirror.com",
            "modelscope.cn",
            "www.modelscope.cn",
            "download.pytorch.org",
        }
    ),
    "github": frozenset(
        {
            "github.com",
            "objects.githubusercontent.com",
            "raw.githubusercontent.com",
            "codeload.github.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com",
        }
    ),
}

PRESET_SUFFIX_DOMAINS: dict[str, frozenset[str]] = {
    "packages": frozenset(),
    "models": frozenset({"huggingface.co", "hf.co", "hf-mirror.com", "modelscope.cn"}),
    "github": frozenset(),
}

_HOSTNAME_RE = re.compile(
    r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"
)
_FORBIDDEN_SUFFIXES = (".local", ".internal", ".localhost", ".lan", ".home.arpa", ".arpa")
_TUN_FAKE_IP_NET = ipaddress.ip_network("198.18.0.0/15")

DEFAULT_MAX_UPLOAD_BYTES = 64 * 1024  # 64 KiB per CONNECT tunnel
DEFAULT_SESSION_UPLOAD_CAP = 4 * 1024 * 1024  # 4 MiB total across session
DEFAULT_MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB per download
CONNECT_TIMEOUT_SECONDS = 15.0
IDLE_TIMEOUT_SECONDS = 120.0
MAX_REDIRECTS = 5
STREAM_CHUNK_BYTES = 16384


def _is_ip_literal(host: str) -> bool:
    candidate = host.strip("[]")
    try:
        ipaddress.ip_address(candidate)
        return True
    except ValueError:
        return False


def validate_hostname_syntax(host: str) -> str:
    """Validate and normalize a public DNS hostname; reject IP literals and local names."""
    norm = host.strip().lower().rstrip(".")
    if not norm or _is_ip_literal(norm):
        raise ValueError(f"IP literals or empty hostnames are forbidden: {host!r}")
    if norm == "localhost" or any(norm.endswith(sfx) for sfx in _FORBIDDEN_SUFFIXES):
        raise ValueError(f"Local/internal hostname is forbidden: {host!r}")
    if not _HOSTNAME_RE.match(norm):
        raise ValueError(f"Invalid hostname syntax: {host!r}")
    return norm


def build_allowlist(
    presets: Sequence[str],
    extra_domains: Sequence[str] = (),
) -> tuple[frozenset[str], frozenset[str]]:
    """Expand preset names and extra domains into (exact_hosts, allowed_suffixes)."""
    exact: set[str] = set()
    suffixes: set[str] = set()
    expanded: list[str] = []
    for p in presets:
        key = p.strip().lower()
        if not key:
            continue
        if key == "all":
            expanded.extend(["packages", "models", "github"])
        elif key in PRESET_EXACT_DOMAINS:
            expanded.append(key)
        else:
            raise ValueError(f"Unknown download allowlist preset: {p!r}")

    for key in expanded:
        exact.update(PRESET_EXACT_DOMAINS[key])
        suffixes.update(PRESET_SUFFIX_DOMAINS[key])

    for raw in extra_domains:
        item = raw.strip().lower()
        if not item:
            continue
        if "*" in item:
            raise ValueError(f"Wildcard domains are forbidden in allowlist: {raw!r}")
        exact.add(validate_hostname_syntax(item))

    if not exact and not suffixes:
        raise ValueError("Download allowlist cannot be empty")
    return frozenset(exact), frozenset(suffixes)


def is_host_allowlisted(
    host: str,
    exact_hosts: frozenset[str],
    allowed_suffixes: frozenset[str],
) -> bool:
    """Return True only if host passes syntax check and matches exact or suffix allowlist."""
    try:
        norm = validate_hostname_syntax(host)
    except ValueError:
        return False
    if norm in exact_hosts:
        return True
    return any(norm == sfx or norm.endswith("." + sfx) for sfx in allowed_suffixes)


def is_ip_allowed(
    ip_str: str,
    *,
    allow_tun_fake_ip: bool = False,
    allow_loopback_for_tests: bool = False,
) -> bool:
    """Validate that a resolved IP address is strictly a safe public address."""
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    if allow_loopback_for_tests and addr.is_loopback:
        return True
    if (
        addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_unspecified
    ):
        return False
    if isinstance(addr, ipaddress.IPv4Address) and allow_tun_fake_ip:
        if addr in _TUN_FAKE_IP_NET:
            return True
    if addr.is_private or addr.is_reserved:
        return False
    return bool(addr.is_global)


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection that connects to a pre-validated IP while verifying hostname SNI/cert."""

    def __init__(
        self,
        hostname: str,
        port: int,
        *,
        pinned_ip: str,
        timeout: float,
        context: ssl.SSLContext,
    ) -> None:
        super().__init__(hostname, port=port, timeout=timeout, context=context)
        self._pinned_ip = pinned_ip

    def connect(self) -> None:
        raw_sock = socket.create_connection((self._pinned_ip, self.port), timeout=self.timeout)
        self.sock = self._context.wrap_socket(raw_sock, server_hostname=self.host)


@dataclass
class DownloadProxyConfig:
    """Configuration for the 127.0.0.1-only download proxy."""

    listen_host: str = "127.0.0.1"
    listen_port: int = 18082
    exact_hosts: frozenset[str] = field(default_factory=frozenset)
    allowed_suffixes: frozenset[str] = field(default_factory=frozenset)
    allow_connect: bool = True
    allow_tun_fake_ip: bool = False
    max_upload_bytes: int = DEFAULT_MAX_UPLOAD_BYTES
    session_upload_cap: int = DEFAULT_SESSION_UPLOAD_CAP
    max_download_bytes: int = DEFAULT_MAX_DOWNLOAD_BYTES
    connect_timeout: float = CONNECT_TIMEOUT_SECONDS
    idle_timeout: float = IDLE_TIMEOUT_SECONDS
    # Internal unit-test hooks only (never exposed as CLI flags in production)
    test_resolver: object | None = None
    allow_loopback_for_tests: bool = False
    allow_http_for_tests: bool = False

    def validate(self) -> None:
        if self.listen_host != "127.0.0.1":
            raise ValueError(
                f"Download proxy must bind strictly to 127.0.0.1, got {self.listen_host!r}"
            )
        if not (0 <= self.listen_port <= 65535):
            raise ValueError(f"Invalid listen port: {self.listen_port}")
        if not self.exact_hosts and not self.allowed_suffixes:
            raise ValueError("Download allowlist cannot be empty")
        if self.max_upload_bytes < 1024:
            raise ValueError("max_upload_bytes must be >= 1024")
        if self.max_download_bytes < 1024:
            raise ValueError("max_download_bytes must be >= 1024")


class _SessionUploadTracker:
    """Thread-safe session-wide outbound byte budget tracker."""

    def __init__(self, cap_bytes: int) -> None:
        self._cap = cap_bytes
        self._used = 0
        self._lock = threading.Lock()

    def try_consume(self, n: int) -> bool:
        with self._lock:
            if self._used + n > self._cap:
                return False
            self._used += n
            return True

    @property
    def used(self) -> int:
        with self._lock:
            return self._used


def resolve_and_validate_target(
    config: DownloadProxyConfig,
    host: str,
    port: int,
) -> tuple[int, str]:
    """Verify host allowlist + DNS public-IP policy and return (0, pinned_ip) or (status, err)."""
    if not is_host_allowlisted(host, config.exact_hosts, config.allowed_suffixes):
        return 403, f"Host {host!r} is not on the download allowlist"

    norm_host = host.strip().lower().rstrip(".")
    try:
        if callable(config.test_resolver):
            ips = list(config.test_resolver(norm_host, port))
        else:
            infos = socket.getaddrinfo(norm_host, port, type=socket.SOCK_STREAM)
            ips = list(dict.fromkeys(info[4][0] for info in infos))
    except OSError as exc:
        return 502, f"DNS resolution failed for {norm_host}: {type(exc).__name__}"

    if not ips:
        return 502, f"No DNS records for {norm_host}"

    # Every resolved address must be safe; prevents mixed private/public SSRF tricks.
    for ip_str in ips:
        if not is_ip_allowed(
            ip_str,
            allow_tun_fake_ip=config.allow_tun_fake_ip,
            allow_loopback_for_tests=config.allow_loopback_for_tests,
        ):
            return 403, f"Blocked non-public resolved IP for {norm_host} (anti-SSRF)"

    return 0, ips[0]


def build_download_proxy_server(config: DownloadProxyConfig) -> ThreadingHTTPServer:
    """Build a 127.0.0.1-bound download-only proxy ThreadingHTTPServer."""
    config.validate()
    ssl_context = ssl.create_default_context()
    session_upload = _SessionUploadTracker(config.session_upload_cap)

    class DownloadProxyHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

        def _send_json(self, status: int, obj: dict[str, object]) -> None:
            payload = json.dumps(obj).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(payload)
            self.wfile.flush()

        def _handle_fetch_url(self, method: str, target_url: str) -> None:
            started = time.monotonic()
            if method not in {"GET", "HEAD"}:
                self._send_json(405, {"error": "Only GET and HEAD are allowed for downloads"})
                return

            current_url = target_url.strip()
            for hop in range(MAX_REDIRECTS + 1):
                parsed = urlsplit(current_url)
                scheme = parsed.scheme.lower()
                host = (parsed.hostname or "").strip()
                if parsed.username or parsed.password:
                    self._send_json(403, {"error": "Credentials in download URL are forbidden"})
                    return
                if scheme == "https":
                    port = parsed.port or 443
                    if port != 443 and not config.allow_loopback_for_tests:
                        self._send_json(403, {"error": f"Only HTTPS port 443 is allowed (got {port})"})
                        return
                elif scheme == "http" and (
                    host.lower() in {"deb.debian.org", "security.debian.org"}
                    or config.allow_http_for_tests
                ):
                    port = parsed.port or 80
                    if port != 80 and not config.allow_loopback_for_tests:
                        self._send_json(403, {"error": f"Only HTTP port 80 is allowed (got {port})"})
                        return
                else:
                    self._send_json(403, {"error": f"Scheme {scheme!r} is forbidden for host {host!r}"})
                    return

                err, ip_or_msg = resolve_and_validate_target(config, host, port)
                if err != 0:
                    LOGGER.warning("proxy=download rejected fetch hop=%d host=%r status=%d reason=%s", hop, host, err, ip_or_msg)
                    self._send_json(err, {"error": ip_or_msg})
                    return
                pinned_ip = ip_or_msg

                req_path = parsed.path or "/"
                if parsed.query:
                    req_path = f"{req_path}?{parsed.query}"

                conn: http.client.HTTPConnection | None = None
                try:
                    if scheme == "https":
                        conn = _PinnedHTTPSConnection(
                            host,
                            port,
                            pinned_ip=pinned_ip,
                            timeout=config.connect_timeout,
                            context=ssl_context,
                        )
                    else:
                        conn = http.client.HTTPConnection(
                            pinned_ip,
                            port,
                            timeout=config.connect_timeout,
                        )
                    conn.connect()
                    if conn.sock is not None:
                        conn.sock.settimeout(config.idle_timeout)
                    host_hdr = host if (scheme == "https" and port == 443) or (scheme == "http" and port == 80) else f"{host}:{port}"
                    conn.request(
                        method,
                        req_path,
                        headers={
                            "Host": host_hdr,
                            "User-Agent": "airgap-download-proxy/1.0",
                            "Connection": "close",
                        },
                    )
                    resp = conn.getresponse()

                    if resp.status in (301, 302, 303, 307, 308):
                        loc = resp.getheader("Location")
                        resp.read()
                        conn.close()
                        conn = None
                        if not loc:
                            self._send_json(502, {"error": "Redirect missing Location header"})
                            return
                        if hop == MAX_REDIRECTS:
                            self._send_json(502, {"error": "Too many redirects"})
                            return
                        current_url = urljoin(current_url, loc)
                        continue

                    self.send_response(resp.status, resp.reason)
                    for h_key, h_val in resp.getheaders():
                        lh = h_key.lower()
                        if lh in {"connection", "keep-alive", "transfer-encoding", "proxy-authenticate", "proxy-authorization", "te", "trailers", "upgrade"}:
                            continue
                        self.send_header(h_key, h_val)
                    self.send_header("Connection", "close")
                    self.end_headers()

                    total_down = 0
                    if method != "HEAD":
                        while True:
                            chunk = resp.read(STREAM_CHUNK_BYTES)
                            if not chunk:
                                break
                            total_down += len(chunk)
                            if total_down > config.max_download_bytes:
                                LOGGER.warning("proxy=download aborted fetch host=%s reason=download_cap", host)
                                break
                            self.wfile.write(chunk)
                        self.wfile.flush()

                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    LOGGER.info(
                        "proxy=download fetch method=%s host=%s status=%d bytes_down=%d duration_ms=%d",
                        method,
                        host,
                        resp.status,
                        total_down,
                        elapsed_ms,
                    )
                    return
                except (http.client.HTTPException, OSError, ssl.SSLError) as exc:
                    LOGGER.error("proxy=download fetch_error host=%s type=%s", host, type(exc).__name__)
                    self._send_json(502, {"error": f"Download upstream error: {type(exc).__name__}"})
                    return
                finally:
                    if conn is not None:
                        try:
                            conn.close()
                        except OSError:
                            pass

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/healthz":
                self._send_json(
                    200,
                    {
                        "status": "ok",
                        "proxy": "download",
                        "connect_enabled": config.allow_connect,
                        "allowlist_exact_count": len(config.exact_hosts),
                        "allowlist_suffix_count": len(config.allowed_suffixes),
                        "max_upload_bytes": config.max_upload_bytes,
                    },
                )
                return
            if self.path.startswith("/fetch?"):
                qs = parse_qs(urlsplit(self.path).query)
                urls = qs.get("url") or []
                if len(urls) != 1 or not urls[0].strip():
                    self._send_json(400, {"error": "Missing single url query parameter"})
                    return
                self._handle_fetch_url("GET", urls[0])
                return
            if self.path.startswith("http://") or self.path.startswith("https://"):
                self._handle_fetch_url("GET", self.path)
                return
            self._send_json(403, {"error": "Use HTTP_PROXY/HTTPS_PROXY or GET /fetch?url=https://..."})

        def do_HEAD(self) -> None:  # noqa: N802
            if self.path.startswith("/fetch?"):
                qs = parse_qs(urlsplit(self.path).query)
                urls = qs.get("url") or []
                if len(urls) != 1 or not urls[0].strip():
                    self._send_json(400, {"error": "Missing single url query parameter"})
                    return
                self._handle_fetch_url("HEAD", urls[0])
                return
            if self.path.startswith("http://") or self.path.startswith("https://"):
                self._handle_fetch_url("HEAD", self.path)
                return
            self._send_json(403, {"error": "Use HTTP_PROXY/HTTPS_PROXY or HEAD /fetch?url=https://..."})

        def do_CONNECT(self) -> None:  # noqa: N802
            started = time.monotonic()
            if not config.allow_connect:
                LOGGER.warning("proxy=download blocked CONNECT target=%r reason=fetch_only_mode", self.path)
                self._send_json(405, {"error": "CONNECT tunneling is disabled (fetch-only mode)"})
                return

            if ":" not in self.path:
                self._send_json(400, {"error": "Invalid CONNECT authority (expected host:port)"})
                return
            host, port_s = self.path.rsplit(":", 1)
            try:
                port = int(port_s)
            except ValueError:
                self._send_json(400, {"error": "Invalid CONNECT port"})
                return

            if port != 443 and not config.allow_loopback_for_tests:
                LOGGER.warning("proxy=download blocked CONNECT host=%r port=%d reason=port_not_443", host, port)
                self._send_json(403, {"error": f"Only port 443 is permitted for CONNECT (got {port})"})
                return

            err, ip_or_msg = resolve_and_validate_target(config, host, port)
            if err != 0:
                LOGGER.warning("proxy=download blocked CONNECT host=%r status=%d reason=%s", host, err, ip_or_msg)
                self._send_json(err, {"error": ip_or_msg})
                return
            pinned_ip = ip_or_msg

            upstream: socket.socket | None = None
            try:
                upstream = socket.create_connection((pinned_ip, port), timeout=config.connect_timeout)
                upstream.settimeout(config.idle_timeout)
            except OSError as exc:
                LOGGER.error("proxy=download connect_failed host=%s type=%s", host, type(exc).__name__)
                self._send_json(502, {"error": f"Failed to connect upstream: {type(exc).__name__}"})
                return

            self.wfile.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            self.wfile.flush()

            client_sock = self.connection
            client_sock.settimeout(config.idle_timeout)
            stats = {"up": 0, "down": 0, "up_aborted": False, "down_aborted": False}
            abort_event = threading.Event()

            def _pump_up() -> None:
                try:
                    while not abort_event.is_set():
                        data = client_sock.recv(STREAM_CHUNK_BYTES)
                        if not data:
                            break
                        if (
                            stats["up"] + len(data) > config.max_upload_bytes
                            or not session_upload.try_consume(len(data))
                        ):
                            stats["up_aborted"] = True
                            abort_event.set()
                            LOGGER.warning(
                                "proxy=download SECURITY_ABORT host=%s reason=outbound_upload_cap_exceeded bytes_up=%d",
                                host,
                                stats["up"] + len(data),
                            )
                            try:
                                upstream.close()
                                client_sock.close()
                            except OSError:
                                pass
                            return
                        stats["up"] += len(data)
                        upstream.sendall(data)
                except OSError:
                    pass
                finally:
                    try:
                        upstream.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass

            def _pump_down() -> None:
                try:
                    while not abort_event.is_set():
                        data = upstream.recv(STREAM_CHUNK_BYTES)
                        if not data:
                            break
                        if stats["down"] + len(data) > config.max_download_bytes:
                            stats["down_aborted"] = True
                            abort_event.set()
                            try:
                                upstream.close()
                                client_sock.close()
                            except OSError:
                                pass
                            return
                        stats["down"] += len(data)
                        client_sock.sendall(data)
                except OSError:
                    pass
                finally:
                    try:
                        client_sock.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass

            t_up = threading.Thread(target=_pump_up, daemon=True)
            t_down = threading.Thread(target=_pump_down, daemon=True)
            t_up.start()
            t_down.start()
            t_up.join()
            t_down.join()

            try:
                upstream.close()
            except OSError:
                pass
            self.close_connection = True
            elapsed_ms = int((time.monotonic() - started) * 1000)
            LOGGER.info(
                "proxy=download connect host=%s ip=%s bytes_up=%d bytes_down=%d up_aborted=%s duration_ms=%d",
                host,
                pinned_ip,
                stats["up"],
                stats["down"],
                stats["up_aborted"],
                elapsed_ms,
            )

        def do_POST(self) -> None:  # noqa: N802
            self._send_json(405, {"error": "POST uploads are forbidden on the download proxy"})

        def do_PUT(self) -> None:  # noqa: N802
            self._send_json(405, {"error": "PUT uploads are forbidden on the download proxy"})

        def do_DELETE(self) -> None:  # noqa: N802
            self._send_json(405, {"error": "DELETE is forbidden on the download proxy"})

        def do_PATCH(self) -> None:  # noqa: N802
            self._send_json(405, {"error": "PATCH is forbidden on the download proxy"})

        def do_OPTIONS(self) -> None:  # noqa: N802
            self._send_json(405, {"error": "OPTIONS is forbidden on the download proxy"})

    server = ThreadingHTTPServer((config.listen_host, config.listen_port), DownloadProxyHandler)
    server.daemon_threads = True
    return server


def main(argv: Sequence[str] | None = None) -> int:
    # Defense-in-depth: scrub any API keys inherited from environment immediately.
    for key_var in SENSITIVE_ENV_VARS_TO_SCRUB:
        os.environ.pop(key_var, None)

    parser = argparse.ArgumentParser(
        description="Host-side 127.0.0.1 zero-key allowlisted download proxy"
    )
    parser.add_argument("--port", type=int, default=18082)
    parser.add_argument("--preset", default="all", help="Comma-separated: all,packages,models,github")
    parser.add_argument("--extra-domains", default="", help="Comma-separated extra trusted domains")
    parser.add_argument("--fetch-only", action="store_true", help="Disable CONNECT tunneling completely")
    parser.add_argument("--allow-tun-fake-ip", action="store_true")
    parser.add_argument("--max-upload-bytes", type=int, default=DEFAULT_MAX_UPLOAD_BYTES)
    parser.add_argument("--session-upload-cap", type=int, default=DEFAULT_SESSION_UPLOAD_CAP)
    parser.add_argument("--max-download-bytes", type=int, default=DEFAULT_MAX_DOWNLOAD_BYTES)
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )

    presets = [p for p in args.preset.split(",") if p.strip()]
    extras = [d for d in args.extra_domains.split(",") if d.strip()]
    exact_hosts, allowed_suffixes = build_allowlist(presets, extras)

    cfg = DownloadProxyConfig(
        listen_host="127.0.0.1",
        listen_port=args.port,
        exact_hosts=exact_hosts,
        allowed_suffixes=allowed_suffixes,
        allow_connect=not args.fetch_only,
        allow_tun_fake_ip=args.allow_tun_fake_ip,
        max_upload_bytes=args.max_upload_bytes,
        session_upload_cap=args.session_upload_cap,
        max_download_bytes=args.max_download_bytes,
    )
    srv = build_download_proxy_server(cfg)

    stop_event = threading.Event()

    def _stop(*_unused: object) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _stop)

    t = threading.Thread(target=srv.serve_forever, name="proxy-download", daemon=True)
    t.start()
    LOGGER.info(
        "Listening strictly on 127.0.0.1:%d (zero-key download proxy, connect=%s, exact=%d, suffix=%d, upload_cap=%dB)",
        cfg.listen_port,
        cfg.allow_connect,
        len(cfg.exact_hosts),
        len(cfg.allowed_suffixes),
        cfg.max_upload_bytes,
    )

    try:
        while not stop_event.is_set():
            stop_event.wait(0.5)
    finally:
        srv.shutdown()
        srv.server_close()
        t.join(timeout=2.0)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
