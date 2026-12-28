"""Session-level orchestration of the real AI pipeline.

``backend_app.api.routes.analysis`` and ``backend_app.api.routes.reports`` both need the
same thing: take a session (plus its answers) and produce genuine vision / speech /
content metrics. That logic lives here so the two routes stay thin and stay in sync.

Stage order per answer (same as ``app.services.analysis_pipeline``):

1. body language (MediaPipe Face Landmarker, FR-17)
2. speech transcription + pace/filler metrics (faster-whisper, FR-18/19)
3. content quality + STAR rating (NVIDIA NIM, FR-20)

Every stage writes incrementally and every stage is allowed to degrade to ``None`` +
``*_error`` instead of aborting the report (FR-41 / FR-43).
"""

from __future__ import annotations

import json
import logging
from typing import Any

from sqlalchemy.orm import Session

from backend_app.database.models import InterviewAnswer, InterviewSession
from backend_app.services import ai_bridge

logger = logging.getLogger("backend_app.session_analysis")

GENERIC_QUESTION = (
    "Tell me about a challenging situation you handled recently: what was the situation, "
    "what was your task, what actions did you take, and what was the result?"
)


# --------------------------------------------------------------------------------
# Persistence helpers
# --------------------------------------------------------------------------------

def _record_vision_frame_counts(
    answer: InterviewAnswer, enhanced: dict[str, Any]
) -> None:
    """Persist the frame accounting for one answer alongside its content feedback.

    It rides in ``content_feedback`` (already a JSON blob, already round-tripped through
    ``feedback_payload``) rather than in a new column, so no migration is required. The
    session rollup reads it back to report "N of M frames contained a face", which is what
    turns an unexplained zero into a diagnosable finding.
    """
    try:
        existing: dict[str, Any] = {}
        if answer.content_feedback:
            try:
                loaded = json.loads(answer.content_feedback)
                if isinstance(loaded, dict):
                    existing = loaded
            except (ValueError, TypeError):
                existing = {}
        existing["vision_details"] = {
            "frames_total": int(enhanced.get("frames_total") or 0),
            "frames_analyzed": int(enhanced.get("frames_analyzed") or 0),
            "frames_with_face": int(enhanced.get("frames_with_face") or 0),
            "face_ratio": (enhanced.get("details") or {}).get("face_ratio"),
            "raw_looking_ratio": (enhanced.get("details") or {}).get("raw_looking_ratio"),
            "reason": (enhanced.get("details") or {}).get("reason"),
        }
        answer.content_feedback = json.dumps(existing)
    except Exception:  # noqa: BLE001 - diagnostics must never break analysis
        logger.debug("could not record vision frame counts for answer %s", answer.id)


def _sync_legacy_columns(answer: InterviewAnswer) -> None:
    """Mirror the new real-analysis columns into the legacy demo columns."""
    answer.transcription = answer.transcript
    answer.ai_feedback = answer.content_feedback
    if answer.duration_seconds is not None and not answer.duration:
        answer.duration = int(round(answer.duration_seconds))
    if answer.eye_contact_score is not None:
        answer.eye_contact_percentage = answer.eye_contact_score
    if answer.head_pose_forward_ratio is not None:
        answer.posture_score = round(answer.head_pose_forward_ratio * 100.0, 1)
    if answer.filler_word_count is not None:
        answer.filler_words = answer.filler_word_count
    if answer.content_quality_score is not None:
        answer.answer_score = answer.content_quality_score
        answer.follows_star_format = answer.star_rating == "full"


def _question_text_for(answer: InterviewAnswer, session: InterviewSession) -> str:
    if answer.question_text:
        return answer.question_text
    return GENERIC_QUESTION


def get_answers(db: Session, session_id: int) -> list[InterviewAnswer]:
    return (
        db.query(InterviewAnswer)
        .filter(InterviewAnswer.session_id == session_id)
        .order_by(InterviewAnswer.order_index.asc(), InterviewAnswer.id.asc())
        .all()
    )


# --------------------------------------------------------------------------------
# Per-answer analysis
# --------------------------------------------------------------------------------

async def analyze_answer(
    db: Session,
    answer: InterviewAnswer,
    session: InterviewSession,
    *,
    force: bool = False,
    run_content: bool = True,
) -> None:
    """Run the three AI stages for one answer and persist the results on ``answer``.

    Each stage commits independently (NFR-8) and is wrapped so that one failing stage
    cannot discard the results of the stages before it.
    """
    answer.analysis_status = "running"
    media = ai_bridge.resolve_media_path(answer.video_path)
    errors: list[str] = []

    # --- Stage 1: body language (MediaPipe Face Landmarker) ----------------------
    needs_media = force or answer.transcript is None or answer.eye_contact_score is None
    media_analyzed = False
    vision_duration = 0.0
    logger.info(
        "analyzing answer %s: video_path=%s (resolved=%s, exists=%s, needs_media=%s)",
        answer.id,
        answer.video_path,
        media,
        bool(media and media.exists()),
        needs_media,
    )
    # Scores already measured live in the browser. Captured before the server pass so that a
    # server pass which fails, or which finds no face in a short clip, can restore them
    # instead of leaving the answer unscored.
    live_vision_scores = {
        column: getattr(answer, column, None)
        for column in (
            "eye_contact_score",
            "head_stability_score",
            "facial_engagement_score",
            "composure_score",
            "vision_score",
        )
    }
    had_live_vision = answer.vision_source == "client" and any(
        value is not None for value in live_vision_scores.values()
    )
    if answer.video_path and media and media.exists() and needs_media:
        # Strict four-dimension scoring (Eye Contact 40 / Head Stability 25 /
        # Facial Engagement 20 / Composure 15). This replaces the legacy gaze-proxy
        # numbers; app/services/vision_service.py is untouched.
        enhanced = await ai_bridge.analyze_vision_enhanced(media)
        server_vision_scores = {
            "eye_contact_score": enhanced.get("eye_contact_score"),
            "head_stability_score": enhanced.get("head_stability_score"),
            "facial_engagement_score": enhanced.get("facial_engagement_score"),
            "composure_score": enhanced.get("composure_score"),
            "vision_score": enhanced.get("vision_score"),
        }
        # Per-field merge, not a wholesale overwrite.
        #
        # The server analyses the uploaded clip; the browser analysed the live stream the
        # candidate actually saw themselves in. A short, dark or off-axis clip often yields
        # nothing server-side even though the live HUD showed a real number, and an earlier
        # version overwrote the live scores with that empty result - which is how the report
        # ended up showing 0 while the HUD showed 77. So: take the server value where it
        # exists, keep the live value where it does not, and record which source won.
        server_has_any = any(
            value is not None for value in server_vision_scores.values()
        )
        for column, server_value in server_vision_scores.items():
            live_value = live_vision_scores[column]
            if server_value is not None:
                setattr(answer, column, server_value)
            elif live_value is not None:
                setattr(answer, column, live_value)
            else:
                setattr(answer, column, None)
        if server_has_any:
            answer.vision_source = "server"
        elif had_live_vision:
            answer.vision_source = "client"
            logger.info(
                "answer %s: server vision produced no scores; kept the live browser scores %s",
                answer.id,
                {k: v for k, v in live_vision_scores.items() if v is not None},
            )
        # Only warn when neither source has a number to show.
        answer.vision_warning = bool(enhanced.get("vision_warning")) and not any(
            getattr(answer, column, None) is not None for column in server_vision_scores
        )
        vision_duration = float(enhanced.get("duration_seconds") or 0.0)
        if vision_duration:
            answer.duration = int(round(vision_duration))
            answer.duration_seconds = vision_duration
        if enhanced.get("vision_error"):
            # Machine code for logs and for the report's structured field; the prose
            # explanation travels alongside it so the UI never has to map codes to sentences.
            errors.append(f"vision: {enhanced['vision_error']}")
            logger.warning(
                "answer %s vision not measured (%s): %s",
                answer.id,
                enhanced["vision_error"],
                (enhanced.get("details") or {}).get("human_reason", "no reason given"),
            )
        details = enhanced.get("details") or {}
        logger.info(
            "vision result for answer %s: eye_contact=%s, head_stability=%s, "
            "facial_engagement=%s, composure=%s, vision_score=%s, duration=%s, "
            "frames=%s/%s, warning=%s",
            answer.id,
            enhanced.get("eye_contact_score"),
            enhanced.get("head_stability_score"),
            enhanced.get("facial_engagement_score"),
            enhanced.get("composure_score"),
            enhanced.get("vision_score"),
            enhanced.get("duration_seconds"),
            enhanced.get("frames_with_face"),
            enhanced.get("frames_analyzed"),
            enhanced.get("vision_warning"),
        )
        logger.info("vision bands for answer %s: %s", answer.id, details)
        _record_vision_frame_counts(answer, enhanced)
        _sync_legacy_columns(answer)

        # Collect the attention findings for the rollup.
        #
        # Taken only when the SERVER produced them. The live browser HUD measures the same
        # thing against the same thresholds, but from the camera stream the candidate saw
        # themselves in, and the report is built from the analysis of the recorded clip.
        # Mixing the two would let a report claim something the recording does not support.
        for finding in enhanced.get("attention_findings") or []:
            if finding not in attention_findings:
                attention_findings.append(str(finding))
        _not_looking = enhanced.get("attention_not_looking_share")
        if isinstance(_not_looking, (int, float)):
            attention_not_looking_share = max(attention_not_looking_share or 0.0, float(_not_looking))
        _off_center = enhanced.get("attention_off_center_share")
        if isinstance(_off_center, (int, float)):
            attention_off_center_share = max(attention_off_center_share or 0.0, float(_off_center))
        db.commit()  # incremental persist (NFR-8)
        media_analyzed = True
    elif answer.video_path and not (media and media.exists()):
        logger.warning(
            "answer %s has video_path=%r but no readable file on disk; "
            "vision cannot run",
            answer.id,
            answer.video_path,
        )

    # --- Stage 2: speech transcription + metrics (faster-whisper) ---------------
    if answer.video_path and media and media.exists() and needs_media:
        speech = await ai_bridge.transcribe_media(media)
        if speech.error:
            errors.append(f"transcription: {speech.error}")
            logger.warning("answer %s transcription error: %s", answer.id, speech.error)
        if speech.media_has_audio:
            new_transcript = (speech.transcript or "").strip()
            existing_transcript = (answer.transcript or "").strip()
            # CJK-aware counts. `len(x.split())` returns 1 for a whole Chinese answer, so
            # the "did the new transcript actually add anything?" comparison below was always
            # true for Chinese - every re-analysis overwrote the browser transcript even when
            # Whisper had produced a worse, shorter one.
            new_words = ai_bridge.count_words(new_transcript)
            existing_words = ai_bridge.count_words(existing_transcript)
            # The browser transcript is what the candidate actually reviewed and edited
            # in the UI, so it stays authoritative. Whisper is the fallback and the
            # source of the timing metrics, but a much shorter Whisper result means the
            # audio was muted / noisy / music-only and any text it produced is a
            # hallucination - adopting it would destroy a good transcript.
            adopt_whisper = (not existing_words) or (new_words >= existing_words * 0.5)
            if adopt_whisper:
                answer.transcript = speech.transcript
                answer.word_count = speech.word_count
            else:
                logger.warning(
                    "answer %s: whisper produced only %d words against an existing "
                    "%d-word transcript; keeping the reviewed transcript and using "
                    "whisper only for timing metrics",
                    answer.id,
                    new_words,
                    existing_words,
                )
                answer.word_count = existing_words
            answer.speech_duration_seconds = (
                speech.speech_duration_seconds or vision_duration
            )
            answer.speaking_pace_wpm = speech.speaking_pace_wpm
            answer.filler_word_count = speech.filler_word_count
            if not answer.duration and speech.media_duration_seconds:
                answer.duration = int(round(speech.media_duration_seconds))
                answer.duration_seconds = speech.media_duration_seconds
        else:
            answer.transcript = answer.transcript or ""
            logger.info("answer %s clip has no audio track", answer.id)
        _sync_legacy_columns(answer)
        db.commit()
        media_analyzed = True

    # --- Stage 3: content quality via NVIDIA NIM ---------------------------------
    transcript = (answer.transcript or "").strip()
    if run_content and transcript and (force or answer.content_quality_score is None):
        content = await ai_bridge.analyze_content_quality(
            transcript=transcript,
            question_text=_question_text_for(answer, session),
            target_role=session.target_role,
            persona=session.persona,
            interview_type=session.interview_type,
        )
        answer.content_quality_score = content.quality_score
        answer.star_rating = content.star_rating
        answer.content_relevance = content.relevance
        if content.quality_score is not None:
            answer.content_feedback = json.dumps(
                {"strengths": content.strengths, "suggestions": content.suggestions}
            )
        answer.content_error = content.content_error
        _sync_legacy_columns(answer)
        db.commit()

    if errors:
        answer.analysis_error = "; ".join(errors)[:500]

    if not (media or answer.transcript):
        answer.analysis_error = answer.analysis_error or "no_media_or_transcript"
    # Flag the vision metrics as missing only when there is genuinely nothing to show. The
    # browser may already have measured them from the live stream, which counts as data even
    # though the uploaded clip turned out to be unusable.
    if not (media or answer.transcript) and not any(
        getattr(answer, column, None) is not None
        for column in (
            "eye_contact_score",
            "head_stability_score",
            "facial_engagement_score",
            "composure_score",
            "vision_score",
        )
    ):
        answer.vision_warning = True
    answer.analysis_status = "done" if not errors else "partial"
    _sync_legacy_columns(answer)
    db.commit()


# --------------------------------------------------------------------------------
# Session-level analysis
# --------------------------------------------------------------------------------

async def analyze_session(
    db: Session,
    session: InterviewSession,
    *,
    force: bool = False,
    run_content: bool = True,
) -> dict[str, Any]:
    """Analyse every answer of ``session`` and roll the results up onto the session."""
    session.analysis_status = "running"
    db.commit()

    answers = get_answers(db, session.id)
    logger.info("analysis starting for session %s: %d answer(s), force=%s", session.id, len(answers), force)
    for answer in answers:
        try:
            await analyze_answer(
                db, answer, session, force=force, run_content=run_content
            )
        except Exception as exc:  # noqa: BLE001 - one bad answer must not kill the report
            # `analysis_error` is rendered on the report page, so it carries a CODE. The
            # exception itself - which names internal modules and absolute paths - goes to
            # the log, where the person who can act on it is already looking.
            logger.exception("Answer %s analysis failed", answer.id)
            answer.analysis_status = "failed"
            answer.analysis_error = "analysis_failed"
            db.commit()

    rollup = rollup_session(session, answers)
    _persist_rollup(db, session, rollup)
    return rollup


OVERALL_WEIGHTS = {
    # Behavioural runs reward the substance of the answer: Content 50 / Vision 30 / Audio 20
    "behavioral": {"content": 0.50, "vision": 0.30, "audio": 0.20},
    # Technical runs are answer-driven, so vision matters less: 60 / 20 / 20
    "technical": {"content": 0.60, "vision": 0.20, "audio": 0.20},
}
# Anything else (including the historical "general") keeps the previous 40/35/25 split.
DEFAULT_OVERALL_WEIGHTS = {"content": 0.40, "vision": 0.35, "audio": 0.25}

# Content may never be worth less than this share of the total, however the other dimensions
# redistribute. Content is the reason the interview exists; a candidate must not be graded
# mostly on body language and delivery.
CONTENT_MIN_SHARE = 0.60


def overall_weights(interview_type: str | None) -> dict[str, float]:
    """Pick the score weighting for an interview type, defaulting conservatively."""
    return OVERALL_WEIGHTS.get(
        (interview_type or "").strip().lower(), DEFAULT_OVERALL_WEIGHTS
    )


def _answer_frame_counts(answer: InterviewAnswer) -> tuple[int, int]:
    """(frames_total, frames_with_face) for one answer, read from its stored feedback.

    The frame counts live in the answer's feedback payload rather than in a dedicated column,
    so they are read defensively: an answer analysed before this existed simply reports zeros.
    """
    try:
        details = answer.feedback_payload().get("vision_details") or {}
        return (
            int(details.get("frames_total") or 0),
            int(details.get("frames_with_face") or 0),
        )
    except Exception:  # noqa: BLE001 - diagnostics must never break a report
        return 0, 0


def _radar_payload(
    *,
    content: float | None,
    vision: float | None,
    audio: float | None,
    structure: float | None,
    confidence: float | None,
) -> dict[str, float | None]:
    """Five 0-100 axes for the report's radar chart, one key per axis.

    ``None`` is passed through as JSON null rather than becoming 0. "Not measured" and
    "scored zero" are different findings: a candidate whose camera failed should not be
    drawn as having no visual presence, and the frontend has to be able to tell the two
    apart or the radar invents a weakness the evidence does not support.
    """

    def axis(value: float | None) -> float | None:
        return round(float(value), 1) if value is not None else None

    return {
        "content": axis(content),
        "vision": axis(vision),
        "audio": axis(audio),
        "structure": axis(structure),
        "confidence": axis(confidence),
    }


def rollup_session(session: InterviewSession, answers: list[InterviewAnswer]) -> dict[str, Any]:
    """Aggregate per-answer metrics into the session-level payload.

    Overall weighting depends on the interview type (Direction 4):
    **behavioral = Content 50% + Vision 30% + Audio 20%**,
    **technical = Content 60% + Vision 20% + Audio 20%**.
    A dimension that could not be measured is treated as 0 for its own weight, never
    silently skipped, so the total never looks better than the evidence supports.
    """
    interview_type = (session.interview_type or "").strip().lower()
    eye_values = [a.eye_contact_score for a in answers if a.eye_contact_score is not None]
    head_values = [a.head_pose_forward_ratio for a in answers if a.head_pose_forward_ratio is not None]
    content_values = [a.content_quality_score for a in answers if a.content_quality_score is not None]
    stability_values = [a.head_stability_score for a in answers if a.head_stability_score is not None]
    engagement_values = [a.facial_engagement_score for a in answers if a.facial_engagement_score is not None]
    composure_values = [a.composure_score for a in answers if a.composure_score is not None]
    vision_values = [a.vision_score for a in answers if a.vision_score is not None]

    eye_contact = ai_bridge.mean(eye_values)
    head_forward = ai_bridge.mean(head_values)
    content = ai_bridge.mean(content_values)
    head_stability = ai_bridge.mean(stability_values)
    engagement = ai_bridge.mean(engagement_values)
    composure = ai_bridge.mean(composure_values)
    vision_score = ai_bridge.mean(vision_values)

    total_words = sum(int(a.word_count or 0) for a in answers)
    filler_count = sum(int(a.filler_word_count or 0) for a in answers)
    speech_seconds = sum(float(a.speech_duration_seconds or 0.0) for a in answers)
    duration = sum(int(a.duration or 0) for a in answers) or int(round(speech_seconds))

    # Answers whose transcript arrived from the browser (no audio track of our own to
    # time) still have a recorded answer duration: use it as the speaking clock so pace
    # and confidence stay meaningful instead of collapsing to zero.
    if speech_seconds <= 0 and total_words > 0:
        fallback_seconds = sum(
            float(a.duration or 0) for a in answers if a.transcript and a.duration
        )
        if fallback_seconds > 0:
            speech_seconds = fallback_seconds

    # Likewise, count filler words straight from the transcript when the transcription
    # stage never ran (uses the same filler list as app.config).
    if filler_count == 0:
        filler_count = sum(
            ai_bridge.count_fillers(a.transcript or "")
            for a in answers
            if not a.filler_word_count
        )

    wpm = (total_words / (speech_seconds / 60.0)) if speech_seconds > 0 else 0.0
    # Three genuinely different states, which the previous two-valued version collapsed:
    #   no words at all            -> 0.0   the candidate said nothing, that IS a zero
    #   words but no speech clock  -> None  nothing to measure pace against; the audio weight
    #                                         must redistribute rather than score a fabricated 0
    #   both present               -> scored
    if not total_words:
        confidence = 0.0
    elif speech_seconds <= 0:
        confidence = None
        logger.info(
            "[rollup] no speech duration recorded for %d words; audio weight will redistribute",
            total_words,
        )
    else:
        confidence = ai_bridge.confidence_score(
            word_count=total_words, wpm=wpm, filler_count=filler_count
        )
    posture = round((head_forward or 0.0) * 100.0, 1) if head_forward is not None else None

    # --- overall weighting depends on the interview type (Direction 4) ---------------
    #   behavioral -> Content 50% + Vision 30% + Audio 20%
    #   technical  -> Content 60% + Vision 20% + Audio 20%
    weights = overall_weights(interview_type)

    # REDISTRIBUTE WHEN VISION COULD NOT BE MEASURED.
    #
    # The previous behaviour scored an unmeasurable vision as 0, so a candidate whose camera
    # failed - or whose clip decoded to nothing - silently lost 35% of their mark for a sensor
    # problem rather than for anything they did. "Not measured" and "scored zero" are
    # different findings and must not collapse into the same number.
    #
    # Instead the vision share is dropped and the remaining weights are scaled back up to
    # 100%, so the total still reflects only evidence that actually exists. For the default
    # 40/35/25 split that lands on roughly 61.5% content / 38.5% audio.
    weights_used = dict(weights)
    redistributed = False
    if vision_score is None:
        remaining = weights["content"] + weights["audio"]
        if remaining > 0:
            weights_used["content"] = weights["content"] / remaining
            weights_used["audio"] = weights["audio"] / remaining
        else:  # pragma: no cover - defensive: both weights cannot be zero
            weights_used["content"] = 0.5
            weights_used["audio"] = 0.5
        weights_used["vision"] = 0.0
        redistributed = True

    # The same treatment for a missing AUDIO score.
    #
    # Only the vision case used to be handled. A clip with no usable speech duration therefore
    # produced confidence 0, which scored identically to a candidate who spoke at 300 wpm for a
    # minute - and unlike a camera failure, that one is not obviously the environment's fault.
    # `confidence_score` now returns None rather than 0 when there is nothing to measure, and
    # that is a "not measured", so it must redistribute like the vision weight does.
    audio_missing = confidence is None
    if audio_missing and weights_used.get("audio", 0.0) > 0.0:
        remaining = weights_used["content"] + weights_used.get("vision", 0.0)
        if remaining > 0:
            weights_used["content"] = weights_used["content"] / remaining
            weights_used["vision"] = weights_used.get("vision", 0.0) / remaining
        else:  # pragma: no cover - defensive
            weights_used["content"] = 1.0
            weights_used["vision"] = 0.0
        weights_used["audio"] = 0.0
        redistributed = True

    # CONTENT FLOOR: 60%, applied ONLY when a weight was actually redistributed.
    #
    # Redistribution alone is not enough. With vision gone, the default 40/35/25 split
    # redistributes to 61.5% content - just over the floor - but other interview types and
    # other missing-dimension combinations can land under it. If they do, content is pulled
    # back up to 60% and the other measured dimension gives up the difference. Without this, a
    # session could in principle be majority-weighted on body language.
    if redistributed and weights_used["content"] < CONTENT_MIN_SHARE:
        deficit = CONTENT_MIN_SHARE - weights_used["content"]
        others = [k for k in ("vision", "audio") if weights_used.get(k, 0.0) > 0.0]
        pool = sum(weights_used[k] for k in others)
        if pool > 0:
            for k in others:
                weights_used[k] -= deficit * (weights_used[k] / pool)
            weights_used["content"] = CONTENT_MIN_SHARE

    content_part = float(content or 0.0) * weights_used["content"]
    vision_part = float(vision_score or 0.0) * weights_used["vision"]
    audio_part = float(confidence or 0.0) * weights_used["audio"]
    score = round(max(0.0, min(100.0, content_part + vision_part + audio_part)), 1)

    """
    Content-dominance cap.

    The weighted sum lets strong non-verbal signals prop up a session in which nothing was
    actually said: 80 on eye contact plus 80 on delivery is 61.5 raw points even with a
    content score of zero, which reports as a mid-pass for a candidate who never answered.
    Content is the reason an interview exists, so it gates the total rather than merely
    contributing to it.

    Tiers, chosen to be defensible rather than arbitrary:
      content < 20  -> cap 25  : nothing was said, or only greetings
      content < 30  -> cap 40  : a token answer
      content < 40  -> cap 55  : thin but not empty
    """
    content_value = float(content or 0.0)
    content_cap: float | None = None
    if content_value < 20:
        content_cap = 25.0
    elif content_value < 30:
        content_cap = 40.0
    elif content_value < 40:
        content_cap = 55.0
    if content_cap is not None and score > content_cap:
        logger.info(
            "[rollup] total capped %.1f -> %.1f: content score %.1f cannot carry a higher overall",
            score, content_cap, content_value,
        )
        score = content_cap

    if vision_score is None:
        logger.info(
            "[rollup] vision not measured -> weights redistributed to %s (content %.0f%% / audio %.0f%%)",
            interview_type or "general",
            weights_used["content"] * 100,
            weights_used["audio"] * 100,
        )

    strengths: list[str] = []
    suggestions: list[str] = []
    relevances: list[str] = []
    content_errors: list[str] = []
    vision_errors: list[str] = []
    # Attention findings hoisted out of the per-answer loop so the report can state the
    # behaviour once, in the candidate's own words, instead of leaving the reader to infer it
    # from four scores per question. Deduplicated on insert - the same habit repeated on every
    # question is one problem, not ten.
    attention_findings: list[str] = []
    attention_not_looking_share: float | None = None
    attention_off_center_share: float | None = None
    vision_warning = False
    frames_total = 0
    frames_with_face = 0
    for answer in answers:
        payload = answer.feedback_payload()
        strengths.extend(payload["strengths"])
        suggestions.extend(payload["suggestions"])
        if answer.content_relevance:
            relevances.append(answer.content_relevance)
        if answer.content_error:
            content_errors.append(answer.content_error)
        if answer.vision_warning:
            vision_warning = True
        if "vision:" in (answer.analysis_error or ""):
            vision_errors.append(answer.analysis_error)
        # Frame accounting is stored per answer so the report can show WHY a score is
        # missing ("0 of 812 frames contained a face") rather than just asserting a zero.
        per_answer_frames = _answer_frame_counts(answer)
        frames_total += per_answer_frames[0]
        frames_with_face += per_answer_frames[1]

    star_values = [ai_bridge.STAR_RATIO.get(a.star_rating or "", None) for a in answers]
    star_ratio = ai_bridge.mean([v for v in star_values if v is not None])

    # Where the vision numbers actually came from. Reported per dimension so the UI can be
    # precise: it is entirely possible for the server to score eye contact from the clip while
    # the live browser scores supplied head stability.
    vision_sources: dict[str, str] = {}
    for column, label in (
        ("eye_contact_score", "eye_contact"),
        ("head_stability_score", "head_stability"),
        ("facial_engagement_score", "facial_engagement"),
        ("composure_score", "composure"),
        ("vision_score", "vision"),
    ):
        values = [getattr(a, column, None) for a in answers]
        present = [v for v in values if v is not None]
        if not present:
            continue
        client_count = sum(1 for a in answers if getattr(a, column, None) is not None and a.vision_source == "client")
        vision_sources[label] = "client" if client_count == len(present) else (
            "mixed" if client_count else "server"
        )
    vision_source = None
    if vision_sources:
        distinct = set(vision_sources.values())
        vision_source = distinct.pop() if len(distinct) == 1 else "mixed"

    return {
        "session_id": session.id,
        "answer_count": len(answers),
        "eye_contact_score": round(eye_contact, 1) if eye_contact is not None else 0.0,
        "eye_contact_band": ai_bridge.eye_contact_band(eye_contact) if eye_contact is not None else "Not measured",
        "head_stability_score": round(head_stability, 1) if head_stability is not None else None,
        "facial_engagement_score": round(engagement, 1) if engagement is not None else None,
        "composure_score": round(composure, 1) if composure is not None else None,
        "vision_score": round(vision_score, 1) if vision_score is not None else None,
        "vision_band": ai_bridge.vision_band(vision_score) if vision_score is not None else "Not measured",
        "vision_source": vision_source,
        "vision_sources": vision_sources,
        "posture_score": round(posture, 1) if posture is not None else 0.0,
        "head_pose_forward_ratio": round(head_forward, 3) if head_forward is not None else 0.0,
        "vision_warning": bool(vision_warning),
        "vision_error": vision_errors[0] if vision_errors else None,
        # Attention findings, in plain words.
        #
        # The vision dimension is four numbers, and a reader cannot tell from "eye contact 45"
        # whether that means a hundred scattered glances or one long stare at the desk. These
        # strings say which it was, in the words the candidate would use, so the report can name
        # the problem instead of leaving the reader to infer it from a score.
        "attention_findings": attention_findings,
        "attention_not_looking_share": attention_not_looking_share,
        "attention_off_center_share": attention_off_center_share,
        "frames_total": frames_total,
        "frames_with_face": frames_with_face,
        "filler_word_count": filler_count,
        "speaking_pace": round(wpm, 1),
        "total_words": total_words,
        "duration": duration,
        "speech_duration_seconds": round(speech_seconds, 2),
        "content_quality_score": round(content, 1) if content is not None else None,
        "star_rating": _dominant_star(answers),
        "star_ratio": round(star_ratio, 2) if star_ratio is not None else None,
        # `confidence` is None when words exist but no speech clock does (see above). Rounding
        # it unconditionally crashed the whole rollup on that path; "not measured" must
        # survive as null rather than becoming a fabricated 0.
        "confidence_score": round(confidence, 1) if confidence is not None else None,
        "answer_quality_score": round(content, 1) if content is not None else 0.0,
        "overall_score": score,
        "score_breakdown": {
            "content": round(content_part, 1),
            "vision": round(vision_part, 1),
            "audio": round(audio_part, 1),
            "weights": weights,
        "interview_type": interview_type,
        },
        # Radar axes. `audio` is the same delivery signal the audio weight already uses;
        # `confidence` reuses composure rather than inventing a second model call, since
        # steadiness on camera is the only confidence-like signal actually measured.
        # `structure` maps the per-answer STAR ratings onto 0/50/100.
        "radar": _radar_payload(
            content=content,
            vision=vision_score,
            audio=confidence if answers else None,
            structure=(star_ratio * 100.0) if star_ratio is not None else None,
            confidence=composure,
        ),
        "grade": ai_bridge.letter_grade(score),
        "strengths": ai_bridge.dedupe(strengths),
        "areas_for_improvement": ai_bridge.dedupe(suggestions),
        "relevance_notes": ai_bridge.dedupe(relevances, limit=4),
        "content_error": content_errors[0] if content_errors else None,
        "ai_feedback": ai_bridge.compose_feedback(
            role=session.target_role,
            eye_contact=eye_contact,
            head_forward=head_forward,
            wpm=wpm,
            filler_count=filler_count,
            total_words=total_words,
            relevance=(relevances[0] if relevances else None),
            content_error=(content_errors[0] if content_errors else None),
            vision_error=(vision_errors[0] if vision_errors else None),
        ),
        "analyzed_at": ai_bridge.utcnow(),
    }


def _dominant_star(answers: list[InterviewAnswer]) -> str | None:
    ratings = [a.star_rating for a in answers if a.star_rating]
    if not ratings:
        return None
    return max(ratings, key=lambda r: ai_bridge.STAR_RATIO.get(r, 0.0))


def _persist_rollup(db: Session, session: InterviewSession, rollup: dict[str, Any]) -> None:
    session.eye_contact_score = rollup["eye_contact_score"]
    session.head_stability_score = rollup["head_stability_score"]
    session.facial_engagement_score = rollup["facial_engagement_score"]
    session.composure_score = rollup["composure_score"]
    session.vision_score = rollup["vision_score"]
    session.posture_score = rollup["posture_score"]
    session.head_pose_forward_ratio = rollup["head_pose_forward_ratio"]
    session.vision_warning = rollup["vision_warning"]
    session.filler_word_count = rollup["filler_word_count"]
    session.speaking_pace = rollup["speaking_pace"]
    session.total_words = rollup["total_words"]
    session.duration = rollup["duration"]
    session.confidence_score = rollup["confidence_score"]
    session.answer_quality_score = rollup["answer_quality_score"]
    session.content_quality_score = rollup["content_quality_score"]
    session.star_rating = rollup["star_rating"]
    session.star_ratio = rollup["star_ratio"]
    session.overall_score = rollup["overall_score"]
    session.strengths = rollup["strengths"]
    session.areas_for_improvement = rollup["areas_for_improvement"]
    session.ai_feedback = rollup["ai_feedback"]
    session.answer_count = rollup["answer_count"]
    session.analyzed_at = rollup["analyzed_at"]
    session.analysis_status = "done"
    session.analysis_error = rollup.get("content_error") or rollup.get("vision_error")
    db.commit()


def serialize_answer(answer: InterviewAnswer) -> dict[str, Any]:
    payload = answer.feedback_payload()
    # Per-answer radar: scalar arithmetic over columns already loaded, no model call.
    words = int(answer.word_count or ai_bridge.count_words(answer.transcript or ""))
    wpm = answer.speaking_pace_wpm
    if wpm is None and words and (answer.speech_duration_seconds or 0) > 0:
        wpm = words / (float(answer.speech_duration_seconds) / 60.0)
    filler_count = answer.filler_word_count
    if filler_count is None:
        filler_count = ai_bridge.count_fillers(answer.transcript or "")
    star_ratio = ai_bridge.STAR_RATIO.get(answer.star_rating or "")
    return {
        "id": answer.id,
        "session_id": answer.session_id,
        "question_id": answer.question_id,
        "order_index": answer.order_index,
        "question_text": answer.question_text,
        "transcript": answer.transcript,
        "duration": answer.duration,
        "duration_seconds": answer.duration_seconds,
        "speech_duration_seconds": answer.speech_duration_seconds,
        "word_count": answer.word_count,
        "speaking_pace_wpm": answer.speaking_pace_wpm,
        "filler_word_count": answer.filler_word_count,
        "eye_contact_score": answer.eye_contact_score,
        "head_pose_forward_ratio": answer.head_pose_forward_ratio,
        "head_stability_score": answer.head_stability_score,
        "facial_engagement_score": answer.facial_engagement_score,
        "composure_score": answer.composure_score,
        "vision_score": answer.vision_score,
        "posture_score": answer.posture_score,
        "vision_warning": answer.vision_warning,
        "vision_source": answer.vision_source,
        "content_quality_score": answer.content_quality_score,
        "star_rating": answer.star_rating,
        "content_relevance": answer.content_relevance,
        "strengths": payload["strengths"],
        "suggestions": payload["suggestions"],
        "analysis_status": answer.analysis_status,
        "analysis_error": answer.analysis_error,
        "content_error": answer.content_error,
        # Same five axes as the session rollup, for the per-question radar. Null means the
        # signal was not measured for this answer (e.g. no camera for vision/confidence).
        "radar": _radar_payload(
            content=answer.content_quality_score,
            vision=answer.vision_score,
            audio=(
                ai_bridge.confidence_score(
                    word_count=words, wpm=float(wpm), filler_count=int(filler_count)
                )
                if wpm is not None and words
                else None
            ),
            structure=star_ratio * 100.0 if star_ratio is not None else None,
            confidence=answer.composure_score,
        ),
        "video_path": answer.video_path,
    }


def stored_payload(session: InterviewSession, answers: list[InterviewAnswer]) -> dict[str, Any]:
    """Build a rollup-shaped payload purely from what is already persisted.

    Used when the caller does not want to (re-)run any AI stage.
    """
    stub_answers = [
        InterviewAnswer(
            order_index=a.order_index,
            transcript=a.transcript,
            word_count=a.word_count,
            filler_word_count=a.filler_word_count,
            speech_duration_seconds=a.speech_duration_seconds,
            duration=a.duration,
            eye_contact_score=a.eye_contact_score,
            head_pose_forward_ratio=a.head_pose_forward_ratio,
            head_stability_score=a.head_stability_score,
            facial_engagement_score=a.facial_engagement_score,
            composure_score=a.composure_score,
            vision_score=a.vision_score,
            vision_warning=a.vision_warning,
            vision_source=a.vision_source,
            content_quality_score=a.content_quality_score,
            star_rating=a.star_rating,
            content_relevance=a.content_relevance,
            content_feedback=a.content_feedback,
            content_error=a.content_error,
            analysis_error=a.analysis_error,
        )
        for a in answers
    ]
    return rollup_session(session, stub_answers)