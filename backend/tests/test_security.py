"""
Access-control regressions: verified-token auth, owner allowlist for the
shared Moodle session, SSRF host matching, rate limiting, CORS.
"""
from __future__ import annotations

from unittest.mock import MagicMock


class TestUserIdVerification:
    def test_unverified_jwt_is_rejected(self, client, supabase_mock):
        """A token Supabase does not verify must not be trusted, even if it
        decodes to a plausible `sub` claim."""
        supabase_mock.auth.get_user.return_value = MagicMock(user=None)
        res = client.post(
            "/api/grades/manual",
            json={"course_name": "x", "grade": 80},
            headers={"Authorization": "Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiJ2aWN0aW0ifQ."},
        )
        assert res.status_code == 401

    def test_x_user_id_header_is_ignored_by_default(self, client):
        res = client.post(
            "/api/grades/manual",
            json={"course_name": "x", "grade": 80},
            headers={"X-User-Id": "someone-else"},
        )
        assert res.status_code == 401

    def test_verification_error_is_401_not_500(self, client, supabase_mock):
        supabase_mock.auth.get_user.side_effect = RuntimeError("boom")
        res = client.post(
            "/api/grades/manual",
            json={"course_name": "x", "grade": 80},
            headers={"Authorization": "Bearer whatever"},
        )
        assert res.status_code == 401


class TestBreakdown:
    def test_requires_verified_user(self, client):
        res = client.post("/api/assignments/breakdown", json={"title": "x"})
        assert res.status_code == 401

    def test_rate_limited_per_user(self, user_client, mocker):
        orch = MagicMock()
        orch.breakdown_assignment.return_value = {"tasks": []}
        mocker.patch("routes.api.get_orchestrator", return_value=orch)
        codes = [
            user_client.post("/api/assignments/breakdown", json={"title": "x"}).status_code
            for _ in range(21)
        ]
        assert codes[:20] == [200] * 20
        assert codes[20] == 429


class TestUniversityAccess:
    def test_public_endpoints_need_no_token(self, client):
        for path in ("/api/university/mode", "/api/university/info"):
            assert client.get(path).status_code == 200

    def test_shared_session_routes_require_token(self, client):
        assert client.get("/api/university/courses").status_code == 401
        assert client.post("/api/university/cookies", json={}).status_code == 401
        assert client.post("/api/university/connect/moodle", json={}).status_code == 401

    def test_shared_session_routes_forbid_non_owner(self, user_client):
        assert user_client.get("/api/university/courses").status_code == 403
        assert user_client.get("/api/university/debug").status_code == 403
        assert user_client.get("/api/university/connect/moodle/poll").status_code == 403

    def test_owner_can_reach_shared_routes(self, owner_client, mocker):
        mocker.patch(
            "routes.university.moodle_scraper.scrape_moodle_courses",
            return_value={"status": "success", "courses": []},
        )
        assert owner_client.get("/api/university/courses").status_code == 200

    def test_non_owner_grades_skip_live_scrape(self, user_client, mocker):
        scrape = mocker.patch("routes.university.moodle_scraper.scrape_grades")
        res = user_client.get("/api/university/grades")
        assert res.status_code == 200
        scrape.assert_not_called()


class TestSsrfHostMatch:
    def test_suffix_lookalike_is_rejected(self, monkeypatch):
        import routes.university as uni
        monkeypatch.setattr(uni, "ALLOWED_UNIVERSITY_DOMAINS", ("bgu.ac.il",))
        assert uni._is_university_url("https://moodle.bgu.ac.il/course/view.php?id=1")
        assert uni._is_university_url("https://bgu.ac.il/")
        assert not uni._is_university_url("https://evilbgu.ac.il/")
        assert not uni._is_university_url("http://moodle.bgu.ac.il/")


class TestCors:
    def test_unknown_vercel_origin_not_allowed(self, client):
        res = client.get("/api/university/mode", headers={"Origin": "https://attacker.vercel.app"})
        assert res.headers.get("Access-Control-Allow-Origin") is None

    def test_production_origin_allowed(self, client):
        origin = "https://bgu-study-organizer.vercel.app"
        res = client.get("/api/university/mode", headers={"Origin": origin})
        assert res.headers.get("Access-Control-Allow-Origin") == origin


class TestHealthDoesNotLeakErrors:
    def test_supabase_error_text_hidden(self, client, supabase_mock):
        supabase_mock.table.side_effect = RuntimeError("secret-connection-string")
        res = client.get("/health")
        assert "secret-connection-string" not in res.get_data(as_text=True)
