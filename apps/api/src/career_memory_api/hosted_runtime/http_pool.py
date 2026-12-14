"""Thread-safe stdlib HTTP/1.1 Keep-Alive connection pool (zero external dependencies).

Eliminates per-request DNS + TCP + TLS 1.3 handshakes on hot outbound calls to pinned
HTTPS origins (Supabase GoTrue ``/auth/v1/user``, JWKS, GitHub API, Cloud Run Worker)
while preserving strict security invariants:
- Never follows 3xx redirects (returns 3xx directly to caller for fail-closed handling).
- Full TLS certificate and hostname verification via ``ssl.create_default_context()``.
- Strictly bounded response streaming (aborts and closes socket on oversize response).
- Single transparent retry ONLY for idempotent ``GET`` requests hitting a stale pooled
  keep-alive socket (never retries fresh connections or non-idempotent methods).
"""

from __future__ import annotations

import http.client
import socket
import ssl
import threading
import time
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass
from urllib.parse import urlsplit

_CHUNK_SIZE = 64 * 1024
_STALE_SOCKET_ERRORS = (
    http.client.RemoteDisconnected,
    http.client.BadStatusLine,
    http.client.CannotSendRequest,
    http.client.ResponseNotReady,
    BrokenPipeError,
    ConnectionResetError,
    ConnectionAbortedError,
)


@dataclass(frozen=True, slots=True)
class PooledHttpResponse:
    """Bounded HTTP/1.1 wire response returned by ``KeepAliveHttpPool``."""

    status_code: int
    headers: dict[str, str]
    body: bytes
    truncated: bool = False


class KeepAliveHttpPool:
    """Bounded per-origin thread-safe ``http.client`` Keep-Alive connection pool."""

    def __init__(
        self,
        *,
        max_idle_per_origin: int = 8,
        idle_ttl_seconds: float = 45.0,
        ssl_context: ssl.SSLContext | None = None,
    ) -> None:
        self._max_idle = max(1, int(max_idle_per_origin))
        self._idle_ttl = max(1.0, float(idle_ttl_seconds))
        self._ssl_context = ssl_context or ssl.create_default_context()
        self._lock = threading.Lock()
        self._idle: dict[
            tuple[str, str, int],
            deque[tuple[http.client.HTTPConnection, float]],
        ] = {}

    def _checkout(
        self,
        key: tuple[str, str, int],
        *,
        timeout_seconds: float,
    ) -> tuple[http.client.HTTPConnection, bool]:
        scheme, host, port = key
        now = time.monotonic()
        stale_conns: list[http.client.HTTPConnection] = []
        reused: http.client.HTTPConnection | None = None

        with self._lock:
            bucket = self._idle.get(key)
            while bucket:
                conn, last_used = bucket.pop()
                if (now - last_used) > self._idle_ttl or conn.sock is None:
                    stale_conns.append(conn)
                    continue
                reused = conn
                break
            if bucket is not None and not bucket:
                self._idle.pop(key, None)

        for conn in stale_conns:
            self._safe_close(conn)

        if reused is not None:
            reused.timeout = timeout_seconds
            try:
                if reused.sock is not None:
                    reused.sock.settimeout(timeout_seconds)
            except OSError:
                self._safe_close(reused)
                return self._create_connection(scheme, host, port, timeout_seconds), False
            return reused, True

        return self._create_connection(scheme, host, port, timeout_seconds), False

    def _create_connection(
        self,
        scheme: str,
        host: str,
        port: int,
        timeout_seconds: float,
    ) -> http.client.HTTPConnection:
        if scheme == "https":
            return http.client.HTTPSConnection(
                host,
                port=port,
                timeout=timeout_seconds,
                context=self._ssl_context,
            )
        if scheme == "http":
            return http.client.HTTPConnection(
                host,
                port=port,
                timeout=timeout_seconds,
            )
        raise ValueError(f"Unsupported URL scheme {scheme!r}.")

    def _checkin(
        self,
        key: tuple[str, str, int],
        conn: http.client.HTTPConnection,
    ) -> None:
        if conn.sock is None:
            self._safe_close(conn)
            return
        evicted: http.client.HTTPConnection | None = None
        now = time.monotonic()
        with self._lock:
            bucket = self._idle.setdefault(key, deque())
            while len(bucket) >= self._max_idle:
                old_conn, _ = bucket.popleft()
                evicted = old_conn
                break
            bucket.append((conn, now))
        if evicted is not None:
            self._safe_close(evicted)

    @staticmethod
    def _safe_close(conn: http.client.HTTPConnection) -> None:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass

    def close_all(self) -> None:
        conns: list[http.client.HTTPConnection] = []
        with self._lock:
            for bucket in self._idle.values():
                while bucket:
                    conns.append(bucket.popleft()[0])
            self._idle.clear()
        for conn in conns:
            self._safe_close(conn)

    def request(
        self,
        *,
        method: str,
        url: str,
        headers: Mapping[str, str] | None = None,
        body: bytes | None = None,
        timeout_seconds: float = 5.0,
        max_bytes: int = 256 * 1024,
    ) -> PooledHttpResponse:
        parts = urlsplit(url.strip())
        scheme = parts.scheme.lower()
        host = parts.hostname or ""
        if not host:
            raise ValueError("URL must include a hostname.")
        port = parts.port or (443 if scheme == "https" else 80)
        target = parts.path or "/"
        if parts.query:
            target = f"{target}?{parts.query}"

        req_headers = {str(k): str(v) for k, v in (headers or {}).items()}
        if not any(k.lower() == "connection" for k in req_headers):
            req_headers["Connection"] = "keep-alive"

        key = (scheme, host, port)
        method_upper = method.strip().upper()
        allow_stale_retry = method_upper in ("GET", "HEAD")

        for attempt in range(2):
            conn, was_reused = self._checkout(key, timeout_seconds=timeout_seconds)
            reusable = False
            try:
                conn.request(method_upper, target, body=body, headers=req_headers)
                resp = conn.getresponse()
                status = int(resp.status)
                resp_headers: dict[str, str] = {}
                for hk, hv in resp.getheaders():
                    resp_headers[str(hk)] = str(hv)

                chunks: list[bytes] = []
                total = 0
                truncated = False
                while True:
                    remaining_plus_one = (max_bytes - total) + 1
                    chunk = resp.read(min(_CHUNK_SIZE, remaining_plus_one))
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        truncated = True
                        chunks.clear()
                        break
                    chunks.append(chunk)

                conn_hdr = ""
                for hk, hv in resp_headers.items():
                    if hk.lower() == "connection":
                        conn_hdr = hv.lower()
                        break
                reusable = (
                    not truncated
                    and not getattr(resp, "will_close", True)
                    and "close" not in conn_hdr
                    and conn.sock is not None
                )
                return PooledHttpResponse(
                    status_code=status,
                    headers=resp_headers,
                    body=b"" if truncated else b"".join(chunks),
                    truncated=truncated,
                )
            except _STALE_SOCKET_ERRORS:
                self._safe_close(conn)
                if was_reused and allow_stale_retry and attempt == 0:
                    continue
                raise
            except (TimeoutError, socket.timeout):
                self._safe_close(conn)
                raise
            except Exception:
                self._safe_close(conn)
                raise
            finally:
                if reusable:
                    self._checkin(key, conn)
                else:
                    self._safe_close(conn)

        raise OSError("Pooled HTTP request failed after stale-socket retry.")


_SHARED_AUTH_HTTP_POOL = KeepAliveHttpPool(max_idle_per_origin=8, idle_ttl_seconds=45.0)
_SHARED_GITHUB_HTTP_POOL = KeepAliveHttpPool(max_idle_per_origin=8, idle_ttl_seconds=45.0)


def get_shared_auth_http_pool() -> KeepAliveHttpPool:
    return _SHARED_AUTH_HTTP_POOL


def get_shared_github_http_pool() -> KeepAliveHttpPool:
    return _SHARED_GITHUB_HTTP_POOL


__all__ = [
    "KeepAliveHttpPool",
    "PooledHttpResponse",
    "get_shared_auth_http_pool",
    "get_shared_github_http_pool",
]
