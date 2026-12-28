"""Real AI services for ``backend_app``.

``ai_bridge`` is a thin adapter over the production services in ``app.services``
(MediaPipe vision, faster-whisper transcription, NVIDIA NIM content scoring).
"""

from backend_app.services.ai_bridge import (  # noqa: F401
    ELECTRICAL_DOMAIN_TOPICS,
    RESUME_CHAR_LIMIT,
    SELF_INTRO_QUESTION,
    TOTAL_QUESTIONS,
    ContentMetrics,
    SpeechMetrics,
    analyze_content_quality,
    build_remaining_questions_prompt,
    compose_feedback,
    confidence_score,
    count_fillers,
    dedupe,
    extract_json_array,
    generate_remaining_questions,
    get_nim_client,
    get_nim_model,
    guess_media_suffix,
    is_electrical_role,
    letter_grade,
    mean,
    nim_chat,
    normalise_questions,
    overall_score,
    pace_score,
    resolve_media_path,
    resolve_nim_api_key,
    store_nim_api_key,
    strip_code_fence,
    strip_reasoning,
    transcribe_media,
)