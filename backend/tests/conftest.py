"""
Shared pytest fixtures.

Every test gets a Flask test client with all external services
(Supabase, Anthropic, Selenium-driven scrapers) stubbed out by default —
real network is forbidden in unit tests. Specific tests can override a
mock to exercise a particular failure path.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

# The backend code uses bare imports (`from config import ...`,
# `from routes.api import ...`). Make those importable from the
# backend/ root regardless of where pytest is invoked from.
_BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))


# ────────────────────────────────────────────────────────────────────────
# Env defaults — set BEFORE importing the app so config.py reads them
# ────────────────────────────────────────────────────────────────────────
os.environ.setdefault("FLASK_ENV", "testing")
os.environ.setdefault("FLASK_SECRET_KEY", "test-secret")
os.environ.setdefault("SUPABASE_URL", "https://test.supabase.co")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test-service-key")
os.environ.setdefault("SUPABASE_ANON_KEY", "test-anon-key")
os.environ.setdefault("ANTHROPIC_API_KEY", "test-anthropic-key")
# The only user allowed to drive the shared Moodle session in tests.
os.environ.setdefault("TEEPO_OWNER_USER_IDS", "test-owner-id")
OWNER_USER_ID = "test-owner-id"
OTHER_USER_ID = "test-other-user-id"
# Don't set GOOGLE_* — leaving them missing exercises the "server not
# configured" branch of the auth route, which is what we want to test.


@pytest.fixture
def supabase_mock(mocker):
    """Mock the supabase_client module everywhere it's imported.

    Returns the mock client so tests can configure responses:
        supabase_mock.table.return_value.select.return_value.execute.return_value.data = [...]
    """
    client = MagicMock()
    # Make the chainable `.table().select().limit().execute()` return data
    # by default — empty rows, no error.
    chain = client.table.return_value
    chain.select.return_value = chain
    chain.eq.return_value = chain
    chain.order.return_value = chain
    chain.limit.return_value = chain
    chain.execute.return_value.data = []

    # auth.get_user used by /api/_user_id() — default to no user
    client.auth.get_user.return_value = MagicMock(user=None)

    mocker.patch("services.supabase_client.get_client", return_value=client)
    return client


@pytest.fixture
def anthropic_mock(mocker):
    """Mock the Anthropic client. Default response is a generic success."""
    client = MagicMock()
    response = MagicMock()
    response.content = [MagicMock(text='{"summary": "test", "tasks": []}')]
    client.messages.create.return_value = response
    mocker.patch("anthropic.Anthropic", return_value=client)
    return client


@pytest.fixture
def app(supabase_mock, anthropic_mock):
    """Flask app instance with services stubbed out."""
    # Import here, AFTER env vars are set + mocks installed, so the app
    # picks up the test-friendly config.
    from app import app as _app
    _app.config["TESTING"] = True
    return _app


@pytest.fixture
def client(app):
    """Flask test client. Use this to make in-process HTTP calls."""
    return app.test_client()


@pytest.fixture(autouse=True)
def _reset_auth_state():
    """Verified-token cache and rate limiters are module-level; reset them
    so one test's mocked user never leaks into another."""
    from services import auth_guard
    auth_guard._token_cache.clear()
    auth_guard.breakdown_rate_limiter._hits.clear()
    auth_guard.chat_rate_limiter._hits.clear()
    yield
    auth_guard._token_cache.clear()


def _authed_client(app, supabase_mock, user_id: str, token: str):
    supabase_mock.auth.get_user.return_value = MagicMock(user=MagicMock(id=user_id))
    c = app.test_client()
    c.environ_base["HTTP_AUTHORIZATION"] = f"Bearer {token}"
    return c


@pytest.fixture
def user_client(app, supabase_mock):
    """Test client whose bearer token verifies as a regular (non-owner) user."""
    return _authed_client(app, supabase_mock, OTHER_USER_ID, "user-token")


@pytest.fixture
def owner_client(app, supabase_mock):
    """Test client whose bearer token verifies as the owner on TEEPO_OWNER_USER_IDS."""
    return _authed_client(app, supabase_mock, OWNER_USER_ID, "owner-token")
