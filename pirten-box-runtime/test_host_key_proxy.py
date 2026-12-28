"""Unit & security tests for host_key_proxy.py."""

from __future__ import annotations

import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import time
import unittest

from host_key_proxy import (
    ProxyChannelConfig,
    SecretScrubber,
    build_proxy_server,
    validate_and_resolve_path,
)


class _MockUpstreamState:
    def __init__(self) -> None:
        self.requests: list[dict[str, object]] = []


def _start_mock_upstream(real_key: str) -> tuple[ThreadingHTTPServer, int, _MockUpstreamState]:
    state = _MockUpstreamState()

    class MockHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return

        def _record(self, method: str) -> bytes:
            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length) if length > 0 else b""
            state.requests.append(
                {
                    "method": method,
                    "path": self.path,
                    "authorization": self.headers.get("Authorization"),
                    "x_api_key": self.headers.get("x-api-key"),
                    "body": body,
                }
            )
            return body

        def do_GET(self) -> None:  # noqa: N802
            self._record("GET")
            payload = json.dumps({"data": [{"id": "mock-model"}]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_POST(self) -> None:  # noqa: N802
            body = self._record("POST")
            if b"trigger_echo_secret" in body:
                payload = f"upstream error leaked {real_key} in body".encode("utf-8")
                self.send_response(500)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            if b"trigger_slow_sse" in body:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                first = b"data: first-token\n\n"
                self.wfile.write(f"{len(first):x}\r\n".encode("ascii") + first + b"\r\n")
                self.wfile.flush()
                time.sleep(1.2)
                second = b"data: [DONE]\n\n"
                self.wfile.write(f"{len(second):x}\r\n".encode("ascii") + second + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
                return

            if b"trigger_stream" in body:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Connection", "close")
                self.end_headers()
                for part in (
                    b"data: chunk-1\n\n",
                    f"data: leak-{real_key}-here\n\n".encode("utf-8"),
                    b"data: [DONE]\n\n",
                ):
                    self.wfile.write(part)
                    self.wfile.flush()
                return

            payload = json.dumps({"ok": True, "path": self.path}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, srv.server_address[1], state


class HostKeyProxySecurityTests(unittest.TestCase):
    REAL_KEY = "placeholder" * 4

    def setUp(self) -> None:
        self.up_srv, self.up_port, self.up_state = _start_mock_upstream(self.REAL_KEY)
        self.proxy_cfg = ProxyChannelConfig(
            name="test_api",
            listen_host="127.0.0.1",
            listen_port=0,
            upstream_base_url=f"http://127.0.0.1:{self.up_port}/provider/v1",
            api_key=self.REAL_KEY,
            mode="test_api",
            allow_insecure_loopback_upstream=True,
            max_body_bytes=4096,
        )
        self.proxy_srv = build_proxy_server(self.proxy_cfg)
        self.proxy_port = self.proxy_srv.server_address[1]
        self.proxy_thread = threading.Thread(target=self.proxy_srv.serve_forever, daemon=True)
        self.proxy_thread.start()

    def tearDown(self) -> None:
        self.proxy_srv.shutdown()
        self.proxy_srv.server_close()
        self.up_srv.shutdown()
        self.up_srv.server_close()

    def test_refuses_non_loopback_listen_host(self) -> None:
        cfg = ProxyChannelConfig(
            name="bad",
            listen_host="0.0.0.0",
            listen_port=18080,
            upstream_base_url="https://free.pirten.com",
            api_key=self.REAL_KEY,
            mode="pirten",
        )
        with self.assertRaises(ValueError):
            cfg.validate()

    def test_refuses_http_non_loopback_upstream(self) -> None:
        cfg = ProxyChannelConfig(
            name="bad",
            listen_host="127.0.0.1",
            listen_port=18080,
            upstream_base_url="http://example.com/v1",
            api_key=self.REAL_KEY,
            mode="pirten",
            allow_insecure_loopback_upstream=True,
        )
        with self.assertRaises(ValueError):
            cfg.validate()

    def test_injects_host_key_and_strips_client_placeholder(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request(
                "POST",
                "/v1/chat/completions",
                body=json.dumps({"model": "demo"}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": "placeholder",
                },
            )
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
        finally:
            conn.close()

        self.assertEqual(resp.status, 200)
        self.assertEqual(data["path"], "/provider/v1/chat/completions")
        self.assertEqual(len(self.up_state.requests), 1)
        self.assertEqual(
            self.up_state.requests[0]["authorization"],
            f"Bearer {self.REAL_KEY}",
        )

    def test_injects_x_api_key_when_client_uses_anthropic_header(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request(
                "POST",
                "/v1/messages",
                body=json.dumps({"model": "demo"}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "x-api-key": "placeholder",
                },
            )
            resp = conn.getresponse()
            resp.read()
        finally:
            conn.close()

        self.assertEqual(resp.status, 200)
        self.assertEqual(self.up_state.requests[0]["x_api_key"], self.REAL_KEY)
        self.assertIsNone(self.up_state.requests[0]["authorization"])

    def test_blocks_connect_ssrf_traversal_and_disallowed_paths(self) -> None:
        # 1. CONNECT tunneling blocked
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request("CONNECT", "example.com:443")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 405)
        finally:
            conn.close()

        # 2. Absolute-URI SSRF blocked
        code, _ = validate_and_resolve_path("pirten", "GET", "http://evil.example/v1/models", "")
        self.assertEqual(code, 403)

        # 3. Path traversal blocked
        code, _ = validate_and_resolve_path("pirten", "GET", "/v1/models/../../etc/passwd", "")
        self.assertEqual(code, 403)

        # 4. Disallowed endpoint blocked
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request("GET", "/v1/admin/secrets")
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 403)
        finally:
            conn.close()

        # Upstream was never contacted for any blocked attempt
        self.assertEqual(len(self.up_state.requests), 0)

    def test_blocks_oversized_body(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request(
                "POST",
                "/v1/chat/completions",
                body=b"A" * 5000,
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 413)
        finally:
            conn.close()
        self.assertEqual(len(self.up_state.requests), 0)

    def test_scrubs_real_key_from_error_and_sse_stream(self) -> None:
        # Non-streaming error body scrub
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request("POST", "/v1/chat/completions", body=b"trigger_echo_secret")
            resp = conn.getresponse()
            text = resp.read().decode("utf-8")
        finally:
            conn.close()
        self.assertEqual(resp.status, 500)
        self.assertNotIn(self.REAL_KEY, text)
        self.assertIn("[REDACTED_HOST_KEY]", text)

        # Streaming SSE scrub
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            conn.request("POST", "/v1/chat/completions", body=b"trigger_stream")
            resp = conn.getresponse()
            text = resp.read().decode("utf-8")
        finally:
            conn.close()
        self.assertEqual(resp.status, 200)
        self.assertNotIn(self.REAL_KEY, text)
        self.assertIn("[REDACTED_HOST_KEY]", text)
        self.assertIn("data: [DONE]", text)

    def test_scrubber_handles_key_split_across_chunks(self) -> None:
        scrubber = SecretScrubber(self.REAL_KEY)
        payload = f"prefix-{self.REAL_KEY}-suffix".encode("utf-8")
        pieces = [payload[i : i + 5] for i in range(0, len(payload), 5)]
        out = b"".join(scrubber.feed(p) for p in pieces) + scrubber.flush()
        self.assertNotIn(self.REAL_KEY.encode("utf-8"), out)
        self.assertIn(b"[REDACTED_HOST_KEY]", out)

    def test_pirten_mode_avoids_double_v1_prefix_for_v1_upstreams(self) -> None:
        code, resolved = validate_and_resolve_path(
            "pirten", "POST", "/v1/chat/completions", "/provider/v1"
        )
        self.assertEqual(code, 0)
        self.assertEqual(resolved, "/provider/v1/chat/completions")
        code2, resolved2 = validate_and_resolve_path(
            "pirten", "POST", "/v1/responses", ""
        )
        self.assertEqual(code2, 0)
        self.assertEqual(resolved2, "/v1/responses")

    def test_claude_messages_beta_query_allowed_but_other_post_queries_blocked(self) -> None:
        code, resolved = validate_and_resolve_path(
            "pirten", "POST", "/v1/messages?beta=true", ""
        )
        self.assertEqual(code, 0)
        self.assertEqual(resolved, "/v1/messages?beta=true")
        code_bad, _ = validate_and_resolve_path(
            "pirten", "POST", "/v1/responses?redirect=http://evil", ""
        )
        self.assertEqual(code_bad, 403)

    def test_sse_streams_first_event_immediately_without_8kb_buffering(self) -> None:
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy_port, timeout=5)
        try:
            t0 = time.monotonic()
            conn.request("POST", "/v1/responses", body=b"trigger_slow_sse")
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            first_line = resp.readline(4096)
            first_delay = time.monotonic() - t0
            rest = resp.read()
        finally:
            conn.close()
        self.assertEqual(first_line, b"data: first-token\n")
        self.assertLess(first_delay, 0.6, f"First SSE line buffered too long: {first_delay:.3f}s")
        self.assertIn(b"data: [DONE]", rest)


if __name__ == "__main__":
    unittest.main()
