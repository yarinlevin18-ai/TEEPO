"""REST API routes for the study platform.

After the Drive-DB migration, the backend no longer owns per-user CRUD
(courses / tasks / assignments / notes / lessons). What's left here are
the two endpoints the frontend still calls:

  - POST /api/assignments/breakdown — LLM-powered subtask generation
  - POST /api/grades/manual         — upsert a manually entered grade

Everything else (Moodle / Portal scraping, sync, catalog, auth) lives
in its own blueprint under backend/routes/.
"""
from datetime import datetime, timezone
from flask import Blueprint, request, jsonify
from orchestrator_wrapper import get_orchestrator
from services import supabase_client as db
from config import logger
from services.auth_guard import breakdown_rate_limiter, require_user

MAX_TITLE = 500
MAX_CONTENT = 50000

api = Blueprint("api", __name__, url_prefix="/api")


def _user_id() -> str:
    """Verified Supabase user id for this request.

    Aborts with 401 JSON when the Authorization bearer token is missing or
    not verified by Supabase. See services/auth_guard.py for the dev-only
    ALLOW_DEV_USER_HEADER escape hatch.
    """
    return require_user()


# ------------------------------------------------------------------ #
#  Assignments — LLM breakdown                                         #
# ------------------------------------------------------------------ #

@api.post("/assignments/breakdown")
def breakdown_assignment():
    """Ask the LLM to break an assignment into ordered subtasks.

    Pure-compute endpoint. The client takes the returned `tasks` and writes
    them into Drive DB. Requires a verified user and is rate limited per
    user because every call spends Claude tokens.
    """
    user_id = _user_id()
    if not breakdown_rate_limiter.allow(user_id):
        return jsonify({"error": "rate_limited", "message": "יותר מדי בקשות. נסה שוב בעוד כמה דקות."}), 429

    body = request.get_json(silent=True) or {}
    title = str(body.get("title", ""))[:MAX_TITLE]
    description = str(body.get("description", ""))[:MAX_CONTENT]
    deadline = str(body.get("deadline", ""))[:64]

    orch = get_orchestrator()
    result = orch.breakdown_assignment(title, description, deadline)

    return jsonify(result)


# ------------------------------------------------------------------ #
#  Grades — manual entry                                              #
# ------------------------------------------------------------------ #

@api.post("/grades/manual")
def create_manual_grade():
    """Create or update a manually-entered grade.

    Coexists with scraped grades (source='moodle' / 'portal'). Uniqueness is
    on (user_id, course_name, semester, component) — re-posting the same
    quartet overwrites the prior value so the user can fix typos without
    accumulating duplicates.
    """
    user_id = _user_id()
    body = request.get_json() or {}

    course_name = (body.get("course_name") or "").strip()
    if not course_name:
        return jsonify({"error": "חסר שם קורס"}), 400
    if len(course_name) > MAX_TITLE:
        return jsonify({"error": "שם קורס ארוך מדי"}), 400

    grade_raw = body.get("grade")
    grade_text = (body.get("grade_text") or "").strip() or None
    if grade_raw is None and not grade_text:
        return jsonify({"error": "חובה למלא ציון מספרי או טקסטואלי"}), 400

    grade_num = None
    if grade_raw is not None:
        try:
            grade_num = float(grade_raw)
        except (TypeError, ValueError):
            return jsonify({"error": "ציון מספרי לא תקין"}), 400
        if not (0 <= grade_num <= 100):
            return jsonify({"error": "ציון חייב להיות בטווח 0–100"}), 400

    credits_raw = body.get("credits")
    credits_num = None
    if credits_raw is not None:
        try:
            credits_num = float(credits_raw)
        except (TypeError, ValueError):
            return jsonify({"error": "נקודות זכות לא תקינות"}), 400
        if not (0 <= credits_num <= 30):
            return jsonify({"error": "נקודות זכות בטווח 0–30"}), 400

    semester = (body.get("semester") or "").strip() or None
    academic_year = (body.get("academic_year") or "").strip() or None
    component = (body.get("component") or "").strip() or None

    if semester and len(semester) > 50:
        return jsonify({"error": "סמסטר ארוך מדי"}), 400
    if academic_year and len(academic_year) > 20:
        return jsonify({"error": "שנת לימודים ארוכה מדי"}), 400
    if component and len(component) > 100:
        return jsonify({"error": "שם רכיב ארוך מדי"}), 400

    now_iso = datetime.now(timezone.utc).isoformat()
    row = {
        "user_id": user_id,
        "course_name": course_name,
        "source": "manual",
        "updated_at": now_iso,
    }
    if grade_num is not None:
        row["grade"] = grade_num
    if grade_text:
        row["grade_text"] = grade_text
    if credits_num is not None:
        row["credits"] = credits_num
    if semester:
        row["semester"] = semester
    if academic_year:
        row["academic_year"] = academic_year
    if component:
        row["component"] = component

    try:
        client = db.get_client()
        # Upsert manually: SELECT existing match, then UPDATE or INSERT.
        # We don't rely on PostgREST on_conflict because the unique index uses
        # COALESCE() expressions which on_conflict can't target directly.
        existing_q = (
            client.table("student_grades")
            .select("id")
            .eq("user_id", user_id)
            .eq("course_name", course_name)
        )
        if semester:
            existing_q = existing_q.eq("semester", semester)
        else:
            existing_q = existing_q.is_("semester", "null")
        if component:
            existing_q = existing_q.eq("component", component)
        else:
            existing_q = existing_q.is_("component", "null")
        existing = existing_q.limit(1).execute()

        if existing.data:
            grade_id = existing.data[0]["id"]
            result = client.table("student_grades").update(row).eq("id", grade_id).execute()
            status_code = 200
        else:
            result = client.table("student_grades").insert(row).execute()
            status_code = 201
    except Exception as e:
        logger.warning(f"[manual_grade] DB error: {e}")
        return jsonify({"error": "שגיאה בשמירת ציון"}), 500

    return jsonify(result.data[0] if result.data else row), status_code
