"""Service layer (SRS NFR-16: Maintainability — Service Layer Separation).

Business logic lives here, isolated from FastAPI route handlers. Each external
capability has its own module:

  * ``vision_service``        -> MediaPipe + OpenCV body-language analysis (SI-1, SI-2)
  * ``transcription_service`` -> faster-whisper speech transcription (SI-3)
  * ``content_service``       -> Anthropic Claude content analysis, BYOK (SI-4)

Service functions accept their dependencies as parameters so they can be unit
tested without a live database or external API (NFR-18).
"""
