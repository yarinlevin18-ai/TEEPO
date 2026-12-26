"""WebSocket handlers for real-time study buddy chat.

Auth: `connect` stays open so the anonymous wakeup banner works
(lib/use-wakeup.ts). `join` and `message` require a Supabase access token,
sent either in the Socket.IO connect `auth` payload ({"token": ...}) or as
data["token"] on `join`. The user id always comes from the verified token,
never from the client.
"""
import time
from flask_socketio import SocketIO, emit, join_room
from orchestrator_wrapper import get_orchestrator
from services import supabase_client as db
from services.auth_guard import chat_rate_limiter, verify_token
from config import logger
import uuid
from datetime import datetime

# Conversation history per socket session
_sessions: dict = {}

# Process boot time — set once at import. Used to detect whether a fresh
# WebSocket connection is hitting a recently-woken backend (Render free tier
# spins us down after 15min idle, so cold starts are common).
_BOOT_TIME = time.time()

# How long after boot a connection still counts as "cold start". 45s gives
# the orchestrator + Supabase pool + Selenium driver enough time to be ready
# without flagging every connection in the first minute as cold.
_COLD_START_WINDOW_SECONDS = 45


def register_socket_events(socketio: SocketIO):

    @socketio.on("connect")
    def on_connect(auth=None):
        sid = _get_sid()
        _sessions[sid] = {"history": [], "conv_id": None, "user_id": None}
        # Optional: verify a token sent with the handshake. A missing or bad
        # token does NOT reject the connection (wakeup events need none).
        token = auth.get("token") if isinstance(auth, dict) else None
        if token:
            _sessions[sid]["user_id"] = verify_token(str(token))

        uptime = time.time() - _BOOT_TIME
        is_cold_start = uptime < _COLD_START_WINDOW_SECONDS
        if is_cold_start:
            # Frontend shows a "TEEPO מתעורר..." overlay until 'ready'
            # arrives. Sending the message text from the server keeps the
            # copy editable in one place.
            emit("wakeup", {
                "status": "starting",
                "message": "TEEPO מתעורר...",
                "uptime_seconds": round(uptime, 1),
            })

        emit("connected", {"message": "מחובר", "cold_start": is_cold_start})

        if is_cold_start:
            # Mark the backend as warm immediately — anyone who connects
            # next sees cold_start=false. The 'ready' event lets the
            # current client dismiss the overlay without polling.
            emit("wakeup", {"status": "ready"})

    @socketio.on("disconnect")
    def on_disconnect():
        sid = _get_sid()
        session = _sessions.pop(sid, None)

        # Save session summary to global memory if meaningful conversation happened
        if session and len(session.get("history", [])) >= 4:
            try:
                orch = get_orchestrator()
                orch.save_session_summary(
                    user_id=session.get("user_id", "anonymous"),
                    messages=session["history"],
                    course_name=session.get("course_name", ""),
                )
            except Exception as e:
                logger.debug(f"Session summary save failed: {e}")

    @socketio.on("join")
    def on_join(data):
        """Client joins its own conversation room. Needs a verified token
        (connect `auth` or data["token"]); any client-sent user_id is ignored."""
        sid = _get_sid()
        data = data if isinstance(data, dict) else {}
        session = _sessions.setdefault(sid, {"history": [], "conv_id": None, "user_id": None})
        token = data.get("token")
        if token:
            session["user_id"] = verify_token(str(token))
        user_id = session.get("user_id")
        if not user_id:
            emit("error", {"message": "נדרשת התחברות", "code": "unauthorized"})
            return
        agent_type = data.get("agent_type", "study_buddy")
        if agent_type not in ("study_buddy", "academic"):
            agent_type = "study_buddy"
        join_room(f"{user_id}:{agent_type}")

        # Load previous conversation
        try:
            res = db.get_conversations(user_id, agent_type)
            if res.data:
                conv = res.data[0]
                session["conv_id"] = conv["id"]
                session["history"] = conv.get("messages", [])
                emit("history_loaded", {"messages": session["history"]})
        except Exception as e:
            logger.debug(f"Failed to load conversation history for {user_id}: {e}")

    @socketio.on("message")
    def on_message(data):
        sid = _get_sid()
        session = _sessions.get(sid)
        user_id = session.get("user_id") if session else None
        if not user_id:
            emit("error", {"message": "נדרשת התחברות", "code": "unauthorized"})
            return
        if not isinstance(data, dict):
            return
        question: str = str(data.get("text", ""))[:5000]
        # Bumped from 10k → 150k to support NotebookLM-style grounding where
        # the client ships entire PDF text as context. Claude Sonnet 4.5 has
        # a 200k context window so this is well within limits.
        context: str = str(data.get("context", ""))[:150_000]
        agent_type: str = data.get("agent_type", "study_buddy")
        course_id: str = str(data.get("course_id", ""))[:64]
        # Mode lets the client opt into strict grounded Q&A (NotebookLM).
        # In "notebook" mode the backend skips web search and uses a
        # system prompt that forbids inventing info outside the context.
        mode: str = str(data.get("mode", ""))[:32]
        if agent_type not in ("study_buddy", "academic"):
            agent_type = "study_buddy"

        if not question.strip():
            return

        if not chat_rate_limiter.allow(user_id):
            emit("error", {"message": "יותר מדי הודעות. נסה שוב בעוד כמה דקות.", "code": "rate_limited"})
            return

        # Emit typing indicator
        emit("typing", {"agent": agent_type})

        # Check if web search will happen and notify client.
        # Skip entirely in notebook mode — grounded answers must come
        # only from the sources the user explicitly attached.
        if mode != "notebook":
            try:
                from services.web_search import should_search
                if should_search(question):
                    emit("searching", {"agent": agent_type})
            except Exception:
                pass

        orch = get_orchestrator()

        # Build course context if a course_id is provided.
        # In notebook mode we skip this entirely — the client already
        # ships the authoritative source text in `context`, and the
        # legacy Supabase course tables are empty post-Drive-migration.
        course_context = ""
        notes_context = ""
        course_name = ""
        if course_id and mode != "notebook":
            try:
                client = db.get_client()
                # Get course info
                # Scope to the caller's own course — course_id comes from the client.
                cr = (client.table("courses").select("title,description")
                      .eq("id", course_id).eq("user_id", user_id).limit(1).execute())
                if cr.data:
                    c = cr.data[0]
                    course_name = c.get('title', '')
                    course_context = f"קורס: {course_name}\nתיאור: {c.get('description', '')}"
                    # Track course name in session for summary on disconnect
                    if sid in _sessions:
                        _sessions[sid]["course_name"] = course_name

                # Get lessons (only once ownership of the course is confirmed)
                lr = None if not cr.data else client.table("lessons").select("title,content,ai_summary").eq("course_id", course_id).order("order_index").limit(20).execute()
                if lr and lr.data:
                    lessons_text = "\n".join([
                        f"- {l.get('title','')}" + (f": {l.get('ai_summary','')[:300]}" if l.get('ai_summary') else "")
                        for l in lr.data
                    ])
                    course_context += f"\n\nשיעורים:\n{lessons_text}"

                # Get user notes
                nr = client.table("course_notes").select("title,content").eq("course_id", course_id).eq("user_id", user_id).order("updated_at", desc=True).limit(5).execute()
                if nr.data:
                    notes_context = "\n---\n".join([
                        f"**{n.get('title','')}**\n{n.get('content','')[:500]}"
                        for n in nr.data
                    ])
            except Exception as e:
                logger.debug(f"Failed to load course context: {e}")

        try:
            if agent_type == "academic":
                university = (str(data.get("university", "")) or "bgu").lower()
                if university not in ("bgu", "tau"):
                    university = "bgu"
                result = orch.get_academic_advice(
                    course_name=context,
                    major=data.get("major", ""),
                    university=university,
                )
                answer = result.get("advice") or result.get("answer", "")
            else:
                result = orch.answer_question(
                    question=question,
                    context=context,
                    history=list(session.get("history", [])),
                    course_context=course_context,
                    notes_context=notes_context,
                    mode=mode,
                )
                answer = result.get("answer", "")
                _sessions[sid]["history"] = result.get("history", [])

            # Persist conversation
            _save_conversation(session, user_id, agent_type, question, answer)

            emit("reply", {"text": answer, "agent": agent_type})

        except Exception as exc:
            logger.error(f"WebSocket message error (user={user_id}, agent={agent_type}): {exc}")
            emit("error", {"message": "שגיאה בעיבוד ההודעה. נסה שוב."})

    # ------------------------------------------------------------------ #

    def _save_conversation(session: dict, user_id: str, agent_type: str, question: str, answer: str):
        conv_id = session.get("conv_id")
        messages = session.get("history", [])
        try:
            if conv_id:
                db.update_conversation(conv_id, {
                    "messages": messages,
                    "last_message_at": datetime.utcnow().isoformat(),
                })
            else:
                conv_id = str(uuid.uuid4())
                session["conv_id"] = conv_id
                db.save_conversation({
                    "id": conv_id,
                    "user_id": user_id,
                    "agent_type": agent_type,
                    "messages": messages,
                })
        except Exception as e:
            logger.warning(f"Failed to save conversation for {user_id}: {e}")


def _get_sid():
    from flask import request as _req
    return _req.sid
