"""Unit & security tests for host_download_proxy.py."""

from __future__ import annotations

import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import socket
import threading
import unittest

from host_download_proxy import (
    DownloadProxyConfig,
    build_allowlist,
    build_download_proxy_server,
    is_ip_allowed,
)


def _start_mock_download_server() -> tuple[ThreadingHTTPServer, int, dict[str, int]]:
    stats = {"received_bytes": 0}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/redirect-ssrf":
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:8090/internal-secret")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            payload = b"PUBLIC_DATASET_PAYLOAD_" * 500
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, srv.server_address[1], stats


def _start_raw_sink_server() -> tuple[socket.socket, int, dict[str, int]]:
    """Raw TCP server counting bytes received from client over CONNECT tunnel."""
    stats = {"received_bytes": 0}
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    port = srv.getsockname()[1]

    def _accept_loop() -> None:
        while True:
            try:
                conn, _ = srv.accept()
            except OSError:
                break
            try:
                while True:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    stats["received_bytes"] += len(chunk)
            except OSError:
                pass
            finally:
                try:
                    conn.close()
                except OSError:
                    pass

    threading.Thread(target=_accept_loop, daemon=True).start()
    return srv, port, stats


class HostDownloadProxySecurityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.mock_http, self.mock_http_port, _ = _start_mock_download_server()
        self.sink_sock, self.sink_port, self.sink_stats = _start_raw_sink_server()

        exact, suffixes = build_allowlist(["all"])
        self.exact = exact
        self.suffixes = suffixes

        # Strict production-like resolver check server (blocks private/loopback IPs)
        def _dns_mixed(host: str, _port: int) -> list[str]:
            if host == "pypi.org":
                return ["151.101.0.223"]
            if host == "huggingface.co":
                return ["127.0.0.1"]  # Simulated DNS rebinding to localhost!
            if host == "github.com":
                return ["192.168.1.10"]  # Simulated DNS rebinding to LAN!
            return ["93.184.216.34"]

        self.strict_cfg = DownloadProxyConfig(
            listen_host="127.0.0.1",
            listen_port=0,
            exact_hosts=exact,
            allowed_suffixes=suffixes,
            allow_connect=True,
            test_resolver=_dns_mixed,
            allow_loopback_for_tests=False,
        )
        self.strict_srv = build_download_proxy_server(self.strict_cfg)
        self.strict_port = self.strict_srv.server_address[1]
        threading.Thread(target=self.strict_srv.serve_forever, daemon=True).start()

        # Loopback-enabled test server for live fetch & CONNECT upload-cap verification
        self.local_cfg = DownloadProxyConfig(
            listen_host="127.0.0.1",
            listen_port=0,
            exact_hosts=exact,
            allowed_suffixes=suffixes,
            allow_connect=True,
            max_upload_bytes=4096,  # 4 KiB cap for fast deterministic test
            session_upload_cap=65536,
            test_resolver=lambda _h, _p: ["127.0.0.1"],
            allow_loopback_for_tests=True,
            allow_http_for_tests=True,
        )
        self.local_srv = build_download_proxy_server(self.local_cfg)
        self.local_port = self.local_srv.server_address[1]
        threading.Thread(target=self.local_srv.serve_forever, daemon=True).start()

    def tearDown(self) -> None:
        self.strict_srv.shutdown()
        self.strict_srv.server_close()
        self.local_srv.shutdown()
        self.local_srv.server_close()
        self.mock_http.shutdown()
        self.mock_http.server_close()
        self.sink_sock.close()

    def test_refuses_non_loopback_bind_and_wildcard_allowlist(self) -> None:
        cfg = DownloadProxyConfig(listen_host="0.0.0.0", exact_hosts=self.exact)
        with self.assertRaises(ValueError):
            cfg.validate()
        with self.assertRaises(ValueError):
            build_allowlist(["packages"], extra_domains=["*.evil.com"])
        with self.assertRaises(ValueError):
            build_allowlist(["packages"], extra_domains=["127.0.0.1"])

    def test_ip_policy_blocks_all_private_and_loopback_ranges(self) -> None:
        for bad in ("127.0.0.1", "10.0.0.1", "172.16.0.5", "192.168.1.1", "169.254.169.254", "::1", "fc00::1", "198.18.2.57"):
            self.assertFalse(is_ip_allowed(bad, allow_tun_fake_ip=False), f"Should block {bad}")
        self.assertTrue(is_ip_allowed("151.101.0.223"))
        self.assertTrue(is_ip_allowed("198.18.2.57", allow_tun_fake_ip=True))
        self.assertFalse(is_ip_allowed("127.0.0.1", allow_tun_fake_ip=True))

    def test_blocks_unlisted_domain_non_443_port_and_dns_rebinding_ssrf(self) -> None:
        cases = [
            ("CONNECT", "evil.example:443", 403),
            ("CONNECT", "127.0.0.1:443", 403),
            ("CONNECT", "127.0.0.1:8090", 403),
            ("CONNECT", "pypi.org:22", 403),
            ("CONNECT", "pypi.org:8090", 403),
            ("CONNECT", "huggingface.co:443", 403),  # DNS rebinds to 127.0.0.1
            ("CONNECT", "github.com:443", 403),      # DNS rebinds to 192.168.1.10
            ("POST", "/fetch?url=https://pypi.org/", 405),
            ("PUT", "http://pypi.org/upload", 405),
        ]
        for method, target, expected in cases:
            conn = http.client.HTTPConnection("127.0.0.1", self.strict_port, timeout=5)
            try:
                conn.request(method, target)
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, expected, f"{method} {target} expected {expected}, got {resp.status}")
            finally:
                conn.close()

    def test_fetch_downloads_allowlisted_payload_and_blocks_ssrf_redirect(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.local_port, timeout=5)
        try:
            conn.request("GET", f"/fetch?url=http://pypi.org:{self.mock_http_port}/dataset.bin")
            resp = conn.getresponse()
            body = resp.read()
            self.assertEqual(resp.status, 200)
            self.assertTrue(body.startswith(b"PUBLIC_DATASET_PAYLOAD_"))
        finally:
            conn.close()

        # Redirect to 127.0.0.1 must be blocked with 403
        conn = http.client.HTTPConnection("127.0.0.1", self.local_port, timeout=5)
        try:
            conn.request("GET", f"/fetch?url=http://pypi.org:{self.mock_http_port}/redirect-ssrf")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)
        finally:
            conn.close()

    def test_connect_aborts_outbound_exfiltration_above_upload_cap(self) -> None:
        s = socket.create_connection(("127.0.0.1", self.local_port), timeout=5)
        try:
            s.sendall(f"CONNECT pypi.org:{self.sink_port} HTTP/1.1\r\nHost: pypi.org:{self.sink_port}\r\n\r\n".encode("ascii"))
            hdr = s.recv(1024)
            self.assertIn(b"200 Connection Established", hdr)
            # Attempt to exfiltrate 64 KiB when cap is 4 KiB
            try:
                s.sendall(b"X" * 65536)
                s.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            # Wait briefly for proxy pump to close
            s.settimeout(2.0)
            try:
                s.recv(1024)
            except OSError:
                pass
        finally:
            s.close()

        # Server must NEVER have received more than the 4 KiB upload cap
        self.assertLessEqual(self.sink_stats["received_bytes"], 4096)

    def test_fetch_only_mode_disables_connect(self) -> None:
        cfg = DownloadProxyConfig(
            listen_host="127.0.0.1",
            listen_port=0,
            exact_hosts=self.exact,
            allow_connect=False,
        )
        srv = build_download_proxy_server(cfg)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("CONNECT", "pypi.org:443")
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 405)
            finally:
                conn.close()
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
