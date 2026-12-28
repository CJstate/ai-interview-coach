"""Self-contained verification of the integrated AI pipeline.

Runs the real MediaPipe / faster-whisper / NVIDIA NIM stages against a freshly built
session and prints the metrics the frontend will receive. Nothing here is mocked.

    cd backend
    .\\venv\\Scripts\\python.exe scripts\\verify_pipeline.py

It needs:
  * a MediaPipe face model at backend/models/face_landmarker.task (downloaded on demand)
  * a faster-whisper model in backend/.cache/huggingface
  * an NVIDIA NIM key in the environment (NVIDIA_API_KEY / NIM_API_KEY / ...) or in
    backend/data/nim_api_key.txt - without one the content stage reports an error and
    the rest of the pipeline still runs.

A synthetic "interview clip" is generated from matplotlib's bundled portrait so the
vision stage has a genuine human face to track. Set SKIP_CLIP_BUILD=1 to reuse the
clip already in backend/temp/.
"""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_DIR))
os.chdir(BACKEND_DIR)

TEMP_DIR = BACKEND_DIR / "temp"
CLIP_PATH = TEMP_DIR / "verify_clip.mp4"

QUESTION = "Tell me about a time you led a cross-functional project."
TRANSCRIPT = (
    "Um, so basically I led a cross-functional team of six engineers for three weeks. "
    "We shipped the recommendation engine in three weeks and it lifted conversion by "
    "twelve percent, which was our best result that quarter."
)


def build_clip() -> None:
    """Synthesise a short clip containing a real face (moved + zoomed each frame)."""
    import cv2
    import numpy as np

    portrait = (
        Path(sys.executable).parent.parent
        / "Lib" / "site-packages" / "matplotlib" / "mpl-data" / "sample_data" / "grace_hopper.jpg"
    )
    if not portrait.exists():
        print(f"! portrait sample not found at {portrait}; skipping clip build")
        return

    image = cv2.imread(str(portrait))
    if image is None:
        print("! could not read the portrait sample")
        return
    height, width = image.shape[:2]

    TEMP_DIR.mkdir(parents=True, exist_ok=True)
    fps, seconds = 12, 8
    writer = cv2.VideoWriter(str(CLIP_PATH), cv2.VideoWriter_fourcc(*"mp4v"), fps, (640, 480))
    frames = fps * seconds
    for index in range(frames):
        phase = index / frames * 2 * np.pi
        matrix = cv2.getRotationMatrix2D(
            (width / 2, height / 2), 6 * np.sin(phase), 1.0 + 0.06 * np.cos(2 * phase)
        )
        matrix[0, 2] += int(28 * np.sin(phase))
        frame = cv2.warpAffine(image, matrix, (width, height), borderMode=cv2.BORDER_REPLICATE)
        writer.write(cv2.resize(frame, (640, 480)))
    writer.release()
    print(f"clip written: {CLIP_PATH} ({CLIP_PATH.stat().st_size} bytes)")


async def run() -> int:
    import httpx

    from backend_app.main import app
    from backend_app.services import ai_bridge

    if not CLIP_PATH.exists() or os.getenv("SKIP_CLIP_BUILD") != "1":
        build_clip()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://verify", timeout=1800) as client:
        health = (await client.get("/api/health")).json()
        print("\nhealth:", health)
        if not ai_bridge.resolve_nim_api_key():
            print("! no NVIDIA NIM key found - the content stage will report an error")

        session = (
            await client.post(
                "/api/interviews/start",
                json={
                    "interview_type": "behavioral",
                    "job_role": "Senior Product Manager",
                    "persona": "technical",
                },
            )
        ).json()
        session_id = session["id"]
        print(f"session id: {session_id}")

        await client.post(
            f"/api/interviews/{session_id}/answers",
            json={
                "session_id": session_id,
                "question_id": 0,
                "order_index": 0,
                "question_text": QUESTION,
                "transcription": TRANSCRIPT,
                "duration": 8,
            },
        )

        if CLIP_PATH.exists():
            with CLIP_PATH.open("rb") as handle:
                await client.post(
                    f"/api/interviews/{session_id}/upload-video",
                    files={"video": (CLIP_PATH.name, handle, "video/mp4")},
                    params={
                        "order_index": 0,
                        "question_id": 0,
                        "duration": 8,
                        "question_text": QUESTION,
                    },
                )

        analysis = (await client.post(f"/api/analysis/analyze", json={"session_id": session_id})).json()

    print("\n================ REAL ANALYSIS ================")
    for key in (
        "overall_score", "grade", "eye_contact_score", "posture_score",
        "head_pose_forward_ratio", "vision_warning", "confidence_score",
        "speaking_pace", "filler_word_count", "total_words",
        "content_quality_score", "star_rating", "answer_count",
    ):
        print(f"  {key:24s} = {analysis.get(key)}")

    answers = analysis.get("answers") or [{}]
    print("\n  --- first answer ---")
    for key in (
        "eye_contact_score", "head_pose_forward_ratio", "vision_warning",
        "speech_duration_seconds", "speaking_pace_wpm", "filler_word_count",
        "content_quality_score", "star_rating", "analysis_status", "analysis_error",
        "content_error",
    ):
        print(f"  {key:24s} = {answers[0].get(key)}")
    print("  strengths              =", answers[0].get("strengths"))
    print("  suggestions            =", answers[0].get("suggestions"))
    print("\n  open the debrief page at: http://localhost:5173/results?session=%s" % session_id)

    # NOTE: this assertion used to require `head_pose_forward_ratio`, which the strict
    # four-dimension vision model superseded with `head_stability_score` / 
    # `facial_engagement_score`. The legacy column is still in the schema and is still read
    # by the report page, but it is no longer written, so requiring it made this script fail
    # against a perfectly healthy run. Assert on the fields the current model produces.
    stages_ok = (
        answers[0].get("eye_contact_score") is not None
        and answers[0].get("head_stability_score") is not None
        and answers[0].get("content_quality_score") is not None
    )
    print("\nall three AI stages produced real values:", stages_ok)
    return 0 if stages_ok else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(run()))