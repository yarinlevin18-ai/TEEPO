"""Request authentication helpers shared by REST routes and Socket.IO.

Only a Supabase access token verified with `auth.get_user` identifies a
user. There is no unverified-JWT or header fallback, except the dev-only
escape hatch (ALLOW_DEV_USER_HEADER=1 outside production).
"""
from __future__ import annotations

import hashlib
import threading
import time
from collections import deque

from flask import abort, jsonify, make_response, request

from config import ALLOW_DEV_USER_HEADER, IS_PRODUCTION, TEEPO_OWNER_USER_IDS, logger
from services import supabase_client as db

_TOKEN_TTL_SECONDS = 300
_MAX_CACHE = 1000

# sha256(token) -> (user_id, expiry). Hashing keeps raw tokens out of memory dumps.
_token_cache: dict[str, tuple[str, float]] = {}
_cache_lock = threading.Lock()


def _cache_key(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def verify_token(token: str | None) -> str | None:
    """Return the Supabase user id for a valid access token, else None."""
    if not token or not isinstance(token, str):
        return None
    key = _cache_key(token)
    now = time.time()
    with _cache_lock:
        cached = _token_cache.get(key)
        if cached and cached[1] > now:
            return cached[0]

    try:
        user_response = db.get_client().auth.get_user(token)
        user = getattr(user_response, "user", None)
        user_id = getattr(user, "id", None) if user else None
    except Exception as e:  # noqa: BLE001 — any failure means "not verified"
        logger.debug(f"Token verification failed: {e}")
        return None

    if not user_id or not isinstance(user_id, str):
        return None

    with _cache_lock:
        _token_cache[key] = (user_id, now + _TOKEN_TTL_SECONDS)
        if len(_token_cache) > _MAX_CACHE:
            for k in [k for k, v in _token_cache.items() if v[1] < now]:
                del _token_cache[k]
            if len(_token_cache) > _MAX_CACHE:
                _token_cache.clear()
    return user_id


def _bearer_token() -> str | None:
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        return auth[7:].strip() or None
    return None


def dev_user_header_allowed() -> bool:
    return bool(ALLOW_DEV_USER_HEADER) and not IS_PRODUCTION


def current_user_id() -> str | None:
    """Verified user id for this HTTP request, or None."""
    user_id = verify_token(_bearer_token())
    if user_id:
        return user_id
    if dev_user_header_allowed():
        dev_id = (request.headers.get("X-User-Id") or "dev-user")[:128]
        logger.warning(f"ALLOW_DEV_USER_HEADER: using unverified dev user {dev_id[:8]}...")
        return dev_id
    return None


def _abort_json(status: int, error: str, message: str) -> None:
    abort(make_response(jsonify({"error": error, "message": message}), status))


def require_user() -> str:
    """Verified user id, or abort with a 401 JSON response."""
    user_id = current_user_id()
    if not user_id:
        _abort_json(401, "unauthorized", "נדרשת התחברות")
    return user_id  # type: ignore[return-value]


def is_owner(user_id: str | None) -> bool:
    return bool(user_id) and user_id in TEEPO_OWNER_USER_IDS


def require_owner() -> str:
    """Verified user who is on TEEPO_OWNER_USER_IDS, else 401/403.
    Fails closed when the allowlist is empty."""
    user_id = require_user()
    if not is_owner(user_id):
        _abort_json(403, "forbidden", "אין הרשאה לחשבון האוניברסיטה המשותף")
    return user_id


class RateLimiter:
    """In-memory sliding-window limiter, per key (e.g. user id).

    Per-process only — good enough for a single Render instance.
    """

    def __init__(self, max_calls: int, window_seconds: float):
        self.max_calls = max_calls
        self.window = window_seconds
        self._hits: dict[str, deque] = {}
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            hits = self._hits.setdefault(key, deque())
            while hits and hits[0] <= now - self.window:
                hits.popleft()
            if len(hits) >= self.max_calls:
                return False
            hits.append(now)
            if len(self._hits) > 5000:
                for k in [k for k, v in self._hits.items() if not v]:
                    del self._hits[k]
            return True


# Budgets for Claude-backed calls: 20 per user per 10 minutes each.
breakdown_rate_limiter = RateLimiter(max_calls=20, window_seconds=600)
chat_rate_limiter = RateLimiter(max_calls=20, window_seconds=600)
