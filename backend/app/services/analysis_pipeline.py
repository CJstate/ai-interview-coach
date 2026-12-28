"""Post-answer analysis pipeline orchestration (SRS Feature 4.3; NFR-3, NFR-8).

Runs asynchronously after a clip is uploaded so the Practitioner can advance to the
next question immediately (NFR-3). Each stage persists its results incrementally as it
completes (NFR-8) and emits SSE progress events (CI-2). A failure in a non-optional
stage marks the Answer ``analysis_failed`` and emits ``pipeline_error`` without
interrupting the Session.

Implemented stages: body language (FR-17) then speech transcription (FR-18/19). The
content-quality stage (FR-20) slots in next in Milestone 3c; its SSE event names
already exist in ``progress``.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import selectinload

from app.db.session import AsyncSessionLocal
from app.logging_config import get_logger
from app.models.answer import InterviewAnswer
from app.models.enums import AnswerStatus
from app.services import (
    app_config_service,
    content_service,
    progress,
    transcription_service,
    vision_service,
)
from app.services.progress import hub

logger = get_logger(__name__)

# Keep strong references to in-flight tasks so they are not garbage-collected.
_background_tasks: set[asyncio.Task] = set()


def launch_pipeline(answer_id: int) -> None:
    """Schedule the analysis pipeline for an answer on the running event loop (NFR-3)."""
    task = asyncio.create_task(run_pipeline(answer_id))
    _background_tasks.add(task)
    task.add_done_callback(_background_tasks.discard)


async def run_pipeline(answer_id: int) -> None:
    """Execute the analysis pipeline for one Answer in its own DB session."""
    async with AsyncSessionLocal() as db:
        # Load the question + session too — the content stage needs them (FR-20).
        answer = await db.scalar(
            select(InterviewAnswer)
            .where(InterviewAnswer.id == answer_id)
            .options(
                selectinload(InterviewAnswer.question),
                selectinload(InterviewAnswer.session),
            )
        )
        if answer is None or answer.video_path is None:
            logger.warning("Pipeline aborted: answer %s missing or has no clip", answer_id)
            return

        logger.info("Pipeline started for answer %s", answer_id)
        hub.publish(answer_id, progress.EV_PIPELINE_STARTED)

        # --- Stage: body-language analysis (FR-17) ---
        hub.publish(answer_id, progress.EV_VISION_STARTED)
        try:
            vision = await asyncio.to_thread(
                vision_service.analyze_video, answer.video_path
            )
        except Exception as exc:  # noqa: BLE001 - contain any failure (FR-43)
            logger.exception("Vision analysis failed for answer %s", answer_id)
            answer.status = AnswerStatus.analysis_failed
            answer.analysis_error = f"vision: {exc}"
            await db.commit()
            hub.publish(
                answer_id,
                progress.EV_PIPELINE_ERROR,
                {"stage": "vision", "error": str(exc)},
            )
            return

        answer.eye_contact_score = vision.eye_contact_score
        answer.head_pose_forward_ratio = vision.head_pose_forward_ratio
        answer.vision_warning = vision.vision_warning
        answer.duration_seconds = vision.duration_seconds
        await db.commit()  # incremental persist (NFR-8)
        hub.publish(
            answer_id,
            progress.EV_VISION_COMPLETE,
            {
                "eye_contact_score": vision.eye_contact_score,
                "head_pose_forward_ratio": vision.head_pose_forward_ratio,
                "vision_warning": vision.vision_warning,
            },
        )

        # --- Stage: speech transcription + metrics (FR-18, FR-19) ---
        hub.publish(answer_id, progress.EV_TRANSCRIPTION_STARTED)
        try:
            # CPU-bound + blocking -> run off the event loop (NFR-3, NFR-7).
            result = await asyncio.to_thread(
                transcription_service.transcribe_clip, answer.video_path
            )
        except Exception as exc:  # noqa: BLE001 - any failure must be contained (FR-43)
            logger.exception("Transcription failed for answer %s", answer_id)
            answer.status = AnswerStatus.analysis_failed
            answer.analysis_error = f"transcription: {exc}"
            await db.commit()
            hub.publish(
                answer_id,
                progress.EV_PIPELINE_ERROR,
                {"stage": "transcription", "error": str(exc)},
            )
            return

        answer.transcript = result.transcript
        answer.word_count = result.word_count
        answer.speech_duration_seconds = result.speech_duration_seconds
        answer.speaking_pace_wpm = result.speaking_pace_wpm
        answer.filler_word_count = result.filler_word_count
        await db.commit()  # incremental persist (NFR-8)
        hub.publish(
            answer_id,
            progress.EV_TRANSCRIPTION_COMPLETE,
            {
                "word_count": result.word_count,
                "speaking_pace_wpm": result.speaking_pace_wpm,
                "filler_word_count": result.filler_word_count,
            },
        )

        # --- Stage: content-quality analysis (FR-20, BYOK, optional) ---
        # Graceful degradation (FR-41): a missing key or a failed call never fails the
        # pipeline. No key -> skipped silently (report shows "Unavailable"); a failure
        # -> content_error recorded (report shows "Error"); FR-42 distinguishes them.
        transcript = (answer.transcript or "").strip()
        if transcript:   # 只要有转录文本就跑内容分析
            hub.publish(answer_id, progress.EV_CONTENT_STARTED)
            try:
                content = await asyncio.to_thread(
                    content_service.analyze_content,
                    transcript=transcript,
                    question_text=answer.question.text,
                    target_role=answer.session.target_role,
                    persona=answer.session.persona,
                    api_key=api_key,
                )
                answer.content_quality_score = content.quality_score
                answer.star_rating = content.star_rating
                answer.content_relevance = content.relevance
                answer.content_feedback = content.feedback
                await db.commit()
                hub.publish(
                    answer_id,
                    progress.EV_CONTENT_COMPLETE,
                    {"content_quality_score": content.quality_score},
                )
            except Exception as exc:  # noqa: BLE001 - optional stage, never fatal (FR-41)
                # Never log the key or transcript (CI-3, NFR-11).
                logger.warning("Content analysis failed for answer %s: %s", answer_id, exc)
                answer.content_error = str(exc)[:500]
                await db.commit()
                hub.publish(
                    answer_id,
                    progress.EV_CONTENT_COMPLETE,
                    {"error": "content_analysis_failed"},
                )

        answer.status = AnswerStatus.analyzed
        answer.analyzed_at = datetime.now(timezone.utc)
        await db.commit()
        logger.info("Pipeline complete for answer %s", answer_id)
        hub.publish(answer_id, progress.EV_PIPELINE_COMPLETE, {"answer_id": answer_id})
