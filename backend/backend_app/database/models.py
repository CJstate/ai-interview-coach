"""
Database models for AI Interview Coach.

Column layout note
------------------
The original ``backend_app`` tables were written for a mock analysis pipeline. The real
AI pipeline (MediaPipe vision + faster-whisper + NVIDIA NIM) produces a richer set of
per-answer metrics, so the columns below were extended. Legacy column names are kept
untouched (the frontend and existing rows depend on them) and the new metrics are
*additive*: ``eye_contact_percentage`` still works, ``eye_contact_score`` is the real
MediaPipe value. ``target_role`` / ``transcription`` are exposed as Python properties so
nothing has to be migrated twice.
"""

from sqlalchemy import Column, Integer, String, Float, DateTime, Text, Boolean, JSON
from sqlalchemy.sql import func
from backend_app.database.database import Base

# Canonical column definitions used by the additive SQLite migration in
# ``backend_app.database.migrations`` (must stay in sync with the models below).
NEW_SESSION_COLUMNS = {
    "persona": "VARCHAR",
    "question_set": "JSON",
    "resume_text": "TEXT",
    "resume_filename": "VARCHAR",
    "vision_warning": "BOOLEAN",
    "head_pose_forward_ratio": "FLOAT",
    "head_stability_score": "FLOAT",
    "facial_engagement_score": "FLOAT",
    "composure_score": "FLOAT",
    "vision_score": "FLOAT",
    "content_quality_score": "FLOAT",
    "star_rating": "VARCHAR",
    "star_ratio": "FLOAT",
    "analysis_status": "VARCHAR",
    "analysis_error": "TEXT",
    "answer_count": "INTEGER",
    "analyzed_at": "DATETIME",
    # Direction 5: /history shows duration as created_at -> completed_at.
    "completed_at": "DATETIME",
    # Language of the interview (en | zh).
    "language": "VARCHAR",
}

NEW_ANSWER_COLUMNS = {
    "video_path": "VARCHAR",
    "question_text": "TEXT",
    "transcript": "TEXT",
    "order_index": "INTEGER",
    "speech_duration_seconds": "FLOAT",
    "duration_seconds": "FLOAT",
    "speaking_pace_wpm": "FLOAT",
    "filler_word_count": "INTEGER",
    "eye_contact_score": "FLOAT",
    "head_pose_forward_ratio": "FLOAT",
    "head_stability_score": "FLOAT",
    "facial_engagement_score": "FLOAT",
    "composure_score": "FLOAT",
    "vision_score": "FLOAT",
    "vision_warning": "BOOLEAN",
    # Which analysis produced the vision scores: "client" = measured live in the browser from
    # the webcam stream, "server" = derived from the uploaded clip. The report shows this so a
    # number is never presented without saying where it came from.
    "vision_source": "VARCHAR",
    "content_quality_score": "FLOAT",
    "star_rating": "VARCHAR",
    "content_relevance": "TEXT",
    "content_feedback": "TEXT",
    "content_error": "TEXT",
    "analysis_status": "VARCHAR",
    "analysis_error": "TEXT",
}


class InterviewSession(Base):
    """
    Stores information about each interview session
    """
    __tablename__ = "interview_sessions"

    id = Column(Integer, primary_key=True, index=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    # Set the first time the session is marked completed. Used by /history to show how
    # long a run actually took (created_at -> completed_at) and to tell "Completed"
    # apart from "Abandoned". Nullable + backfilled in migrations.
    completed_at = Column(DateTime(timezone=True), nullable=True)

    # Interview metadata
    interview_type = Column(String, default="general")  # behavioral, technical, general
    # Language the interview is conducted in ("en" | "zh"). Persisted so a report opened
    # later, or a page refresh mid-interview, still knows which language to render.
    # Nullable + backfilled to "en" by migrations, like the other additive columns.
    language = Column(String, nullable=True, default="en")
    job_role = Column(String, nullable=True)  # Target job role
    job_description = Column(Text, nullable=True)  # Optional job description
    persona = Column(String, nullable=True)  # friendly | technical | formal
    question_set = Column(JSON, nullable=True)  # NIM-generated questions for this session
    resume_text = Column(Text, nullable=True)  # Extracted plain text of the uploaded CV
    resume_filename = Column(String, nullable=True)  # Original upload filename

    # Video information
    video_path = Column(String, nullable=True)  # Path to recorded video
    duration = Column(Integer, default=0)  # Duration in seconds

    # Overall scores (0-100)
    overall_score = Column(Float, default=0.0)
    eye_contact_score = Column(Float, default=0.0)
    posture_score = Column(Float, default=0.0)
    confidence_score = Column(Float, default=0.0)
    answer_quality_score = Column(Float, default=0.0)

    # Real vision metrics (0-100 / 0-1)
    head_pose_forward_ratio = Column(Float, default=0.0)
    # Strict four-dimension vision scoring (see ai_bridge.VISION_WEIGHTS)
    head_stability_score = Column(Float, nullable=True)
    facial_engagement_score = Column(Float, nullable=True)
    composure_score = Column(Float, nullable=True)
    vision_score = Column(Float, nullable=True)
    vision_warning = Column(Boolean, default=False)

    # Speech metrics
    filler_word_count = Column(Integer, default=0)
    speaking_pace = Column(Float, default=0.0)  # Words per minute
    total_words = Column(Integer, default=0)

    # Real content metrics (NVIDIA NIM)
    content_quality_score = Column(Float, nullable=True)
    star_rating = Column(String, nullable=True)  # none | partial | full
    star_ratio = Column(Float, nullable=True)  # 0.0 / 0.5 / 1.0

    # AI feedback
    ai_feedback = Column(Text, nullable=True)  # LLM overall feedback
    strengths = Column(JSON, nullable=True)  # List of strengths
    areas_for_improvement = Column(JSON, nullable=True)  # List of improvements

    # Pipeline bookkeeping
    analysis_status = Column(String, default="pending")  # pending | running | done | failed
    analysis_error = Column(Text, nullable=True)
    answer_count = Column(Integer, default=0)
    analyzed_at = Column(DateTime(timezone=True), nullable=True)

    # Session status
    is_completed = Column(Boolean, default=False)
    is_deleted = Column(Boolean, default=False)  # Soft delete for old videos

    # --- Compatibility aliases -------------------------------------------------
    # ``app.models.InterviewSession`` calls this field ``target_role``; the demo schema
    # called it ``job_role``. Expose both without duplicating storage.
    @property
    def target_role(self) -> str:
        # No default role. The old "Software Engineer" fallback leaked into question
        # generation and scoring for every session whose resume said "电气工程师", which is
        # the exact cross-role corruption this project now treats as a data bug. An empty
        # string tells callers "not known yet" so they can derive it from the resume.
        return self.job_role or ""

    @target_role.setter
    def target_role(self, value: str) -> None:
        self.job_role = value

    @property
    def total_filler_words(self) -> int:
        return int(self.filler_word_count or 0)


class Question(Base):
    """
    Interview questions database
    """
    __tablename__ = "questions"

    id = Column(Integer, primary_key=True, index=True)

    # Question details
    question_text = Column(Text, nullable=False)
    question_type = Column(String, default="behavioral")  # behavioral, technical, situational
    difficulty = Column(String, default="medium")  # easy, medium, hard
    category = Column(String, nullable=True)  # leadership, problem-solving, etc.

    # For software engineering interviews
    is_technical = Column(Boolean, default=False)
    tech_stack = Column(JSON, nullable=True)  # ["python", "react", etc.]

    # Metadata
    usage_count = Column(Integer, default=0)
    created_at = Column(DateTime(timezone=True), server_default=func.now())


class InterviewAnswer(Base):
    """
    Individual answers within an interview session.

    Legacy columns (transcription / duration / eye_contact_percentage / filler_words)
    are preserved for backwards compatibility and are kept in sync with the new
    real-analysis columns by the analysis pipeline.
    """
    __tablename__ = "interview_answers"

    id = Column(Integer, primary_key=True, index=True)
    session_id = Column(Integer, nullable=False, index=True)  # Foreign key to InterviewSession
    question_id = Column(Integer, nullable=False, default=0)  # 0 = ad-hoc (no question bank row)

    # Raw recording
    video_path = Column(String, nullable=True)

    # Answer content
    transcription = Column(Text, nullable=True)  # legacy alias of ``transcript``
    transcript = Column(Text, nullable=True)  # Real faster-whisper output
    question_text = Column(Text, nullable=True)  # Denormalised question, for LLM scoring
    order_index = Column(Integer, default=0)
    duration = Column(Integer, default=0)  # Answer duration in seconds (legacy, int)
    duration_seconds = Column(Float, nullable=True)  # Real clip duration from vision stage
    speech_duration_seconds = Column(Float, nullable=True)  # First-to-last spoken span

    # Metrics for this specific answer
    eye_contact_percentage = Column(Float, default=0.0)  # legacy alias of eye_contact_score
    eye_contact_score = Column(Float, nullable=True)  # Real MediaPipe value (0-100)
    head_pose_forward_ratio = Column(Float, nullable=True)  # Real MediaPipe value (0-1)
    # Strict four-dimension vision scoring (Eye Contact 40 / Head Stability 25 /
    # Facial Engagement 20 / Composure 15 -> vision_score)
    head_stability_score = Column(Float, nullable=True)
    facial_engagement_score = Column(Float, nullable=True)
    composure_score = Column(Float, nullable=True)
    vision_score = Column(Float, nullable=True)
    vision_warning = Column(Boolean, default=False)
    vision_source = Column(String, nullable=True)  # "client" (live HUD) | "server" (clip)
    posture_score = Column(Float, default=0.0)  # derived from head-pose forward ratio
    filler_words = Column(Integer, default=0)  # legacy alias of filler_word_count
    filler_word_count = Column(Integer, nullable=True)
    word_count = Column(Integer, default=0)
    speaking_pace_wpm = Column(Float, nullable=True)

    # AI evaluation
    answer_score = Column(Float, default=0.0)  # legacy alias of content_quality_score
    content_quality_score = Column(Float, nullable=True)  # Real NVIDIA NIM score (0-100)
    star_rating = Column(String, nullable=True)  # none | partial | full
    content_relevance = Column(Text, nullable=True)
    content_feedback = Column(Text, nullable=True)  # JSON {"strengths": [], "suggestions": []}
    content_error = Column(Text, nullable=True)
    follows_star_format = Column(Boolean, default=False)

    # Pipeline bookkeeping
    analysis_status = Column(String, default="pending")
    analysis_error = Column(Text, nullable=True)
    ai_feedback = Column(Text, nullable=True)  # legacy alias of content_feedback

    # Timestamps
    started_at = Column(DateTime(timezone=True), server_default=func.now())
    completed_at = Column(DateTime(timezone=True), nullable=True)

    # --- Helpers ---------------------------------------------------------------
    @property
    def has_media(self) -> bool:
        return bool(self.video_path)

    def feedback_payload(self) -> dict:
        """Return ``{"strengths": [...], "suggestions": [...]}`` from content_feedback."""
        import json

        if not self.content_feedback:
            return {"strengths": [], "suggestions": []}
        try:
            data = json.loads(self.content_feedback)
        except (ValueError, TypeError):
            return {"strengths": [], "suggestions": [str(self.content_feedback)]}
        if not isinstance(data, dict):
            return {"strengths": [], "suggestions": [str(data)]}
        return {
            "strengths": list(data.get("strengths") or []),
            "suggestions": list(data.get("suggestions") or []),
        }


class UserProgress(Base):
    """
    Track user progress over time
    """
    __tablename__ = "user_progress"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, default="default")  # For future multi-user support

    # Progress metrics
    total_sessions = Column(Integer, default=0)
    total_questions_answered = Column(Integer, default=0)
    average_score = Column(Float, default=0.0)

    # Improvement tracking
    first_session_score = Column(Float, nullable=True)
    latest_session_score = Column(Float, nullable=True)
    improvement_percentage = Column(Float, default=0.0)

    # Timestamps
    last_practice_date = Column(DateTime(timezone=True), nullable=True)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())