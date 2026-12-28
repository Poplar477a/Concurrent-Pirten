"""Minimal zero-secret Unix-socket <-> TCP byte bridge for air-gapped sandboxes.

Two modes:
- relay:    listens on fixed Unix domain sockets and dials fixed host:port
            (runs in minimal pirten-egress-relay sidecar, holds ZERO secrets).
- loopback: listens strictly on 127.0.0.1:<port> inside a --network none
            sandbox container and dials fixed Unix domain sockets.
"""

from __future__ import annotations

import argparse
import os
import signal
import socket
import sys
import threading
from typing import Callable, Sequence

BUFFER_SIZE = 16384


def _pipe_half(src: socket.socket, dst: socket.socket) -> None:
    try:
        while True:
            data = src.recv(BUFFER_SIZE)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def _handle_pair(client: socket.socket, dial_upstream: Callable[[], socket.socket]) -> None:
    upstream: socket.socket | None = None
    try:
        upstream = dial_upstream()
        t1 = threading.Thread(target=_pipe_half, args=(client, upstream), daemon=True)
        t2 = threading.Thread(target=_pipe_half, args=(upstream, client), daemon=True)
        t1.start()
        t2.start()
        t1.join()
        t2.join()
    except OSError:
        pass
    finally:
        for sock in (client, upstream):
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass


def _serve_listener(
    listener: socket.socket,
    dial_upstream: Callable[[], socket.socket],
    stop_event: threading.Event,
) -> None:
    listener.settimeout(0.5)
    while not stop_event.is_set():
        try:
            client, _ = listener.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        threading.Thread(
            target=_handle_pair,
            args=(client, dial_upstream),
            daemon=True,
        ).start()


def _parse_tcp(spec: str) -> tuple[str, int]:
    host, port_s = spec.rsplit(":", 1)
    port = int(port_s)
    if not (1 <= port <= 65535):
        raise ValueError(f"Invalid port: {port}")
    return host, port


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Unix-socket / loopback bridge")
    parser.add_argument("mode", choices=["relay", "loopback"])
    parser.add_argument(
        "--route",
        action="append",
        required=True,
        help="relay: /path/to.sock=host:port | loopback: 127.0.0.1:port=/path/to.sock",
    )
    args = parser.parse_args(argv)

    stop_event = threading.Event()

    def _stop(*_unused: object) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)

    listeners: list[socket.socket] = []
    threads: list[threading.Thread] = []
    created_socks: list[str] = []

    try:
        for item in args.route:
            if "=" not in item:
                raise ValueError(f"Invalid --route {item!r}, expected left=right")
            left, right = item.split("=", 1)

            if args.mode == "relay":
                sock_path = left.strip()
                target_host, target_port = _parse_tcp(right.strip())
                parent = os.path.dirname(sock_path)
                if parent:
                    os.makedirs(parent, exist_ok=True)
                if os.path.exists(sock_path):
                    os.unlink(sock_path)
                srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                srv.bind(sock_path)
                os.chmod(sock_path, 0o600)
                srv.listen(64)
                created_socks.append(sock_path)

                def _make_tcp_dialer(h: str, p: int) -> Callable[[], socket.socket]:
                    def _dial() -> socket.socket:
                        return socket.create_connection((h, p), timeout=15.0)

                    return _dial

                dialer = _make_tcp_dialer(target_host, target_port)
            else:
                bind_host, bind_port = _parse_tcp(left.strip())
                if bind_host != "127.0.0.1":
                    raise ValueError(f"loopback mode must bind 127.0.0.1, got {bind_host!r}")
                sock_path = right.strip()
                srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                srv.bind((bind_host, bind_port))
                srv.listen(64)

                def _make_unix_dialer(sp: str) -> Callable[[], socket.socket]:
                    def _dial() -> socket.socket:
                        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                        s.settimeout(15.0)
                        s.connect(sp)
                        s.settimeout(None)
                        return s

                    return _dial

                dialer = _make_unix_dialer(sock_path)

            listeners.append(srv)
            t = threading.Thread(
                target=_serve_listener,
                args=(srv, dialer, stop_event),
                daemon=True,
            )
            t.start()
            threads.append(t)

        while not stop_event.is_set():
            stop_event.wait(0.5)
    finally:
        stop_event.set()
        for srv in listeners:
            try:
                srv.close()
            except OSError:
                pass
        for t in threads:
            t.join(timeout=2.0)
        for sp in created_socks:
            try:
                if os.path.exists(sp):
                    os.unlink(sp)
            except OSError:
                pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
