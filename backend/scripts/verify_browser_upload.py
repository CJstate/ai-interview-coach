"""Regression test for the exact chain the browser uses, without a browser.

Builds a Chrome-style WebM (VP9 video + Opus audio, what MediaRecorder produces) that
contains a real human face, uploads it through the identical multipart contract that
``frontend/src/components/Interview/InterviewSession.jsx`` uses, then runs the analysis
pipeline and reports the vision / speech / content metrics.

    cd backend
    .\\venv\\Scripts\\python.exe scripts\\verify_browser_upload.py

It is the fastest way to tell whether a zero-score report is a backend problem or a
frontend upload problem: if this script reports real eye-contact numbers, the backend
vision chain is healthy and the next thing to check is ``GET /api/analysis/diagnose/{id}``
against the user's real session.

Leaves the created session in the database so the debrief page can be opened at
``/results?session=<SIM_SESSION_ID>``.
"""

import asyncio
import os
import sys

from pathlib import Path
BACKEND_DIR = Path(__file__).resolve().parents[1]
os.chdir(BACKEND_DIR)
sys.path.insert(0, str(BACKEND_DIR))
os.environ.setdefault("CV_FRAME_SAMPLE_INTERVAL", "2")

import av
import cv2
import numpy as np

PORTRAIT = os.path.join(
    os.path.dirname(os.path.dirname(sys.executable)),
    "Lib", "site-packages", "matplotlib", "mpl-data", "sample_data", "grace_hopper.jpg",
)
CLIP = str(BACKEND_DIR / "temp" / "browser_sim.webm")
QUESTION = "Tell me about a time you led a cross-functional project."


def build_browser_style_webm() -> None:
    """VP9 video + Opus audio in WebM, the exact shape MediaRecorder produces."""
    image = cv2.imread(PORTRAIT)
    assert image is not None, "portrait sample missing"
    h, w = image.shape[:2]
    fps, seconds = 30, 6
    total = fps * seconds

    with av.open(CLIP, mode="w", format="webm") as container:
        v_stream = container.add_stream("libvpx-vp9", rate=fps)
        v_stream.width, v_stream.height = w, h
        v_stream.pix_fmt = "yuv420p"
        a_stream = container.add_stream("libopus", rate=48000)
        a_stream.layout = "mono"

        tone_phase = 0.0
        for i in range(total):
            phase = i / total * 2 * np.pi
            M = cv2.getRotationMatrix2D((w / 2, h / 2), 8 * np.sin(phase), 1.0 + 0.08 * np.cos(2 * phase))
            M[0, 2] += int(35 * np.sin(phase))
            frame = cv2.warpAffine(image, M, (w, h), borderMode=cv2.BORDER_REPLICATE)
            v_frame = av.VideoFrame.from_ndarray(frame, format="bgr24")
            for packet in v_stream.encode(v_frame):
                container.mux(packet)

            # Silent-but-present audio track, so the container has an audio stream.
            samples = np.zeros(480, dtype=np.int16)
            tone_phase += 2 * np.pi * 180 / 48000
            a_frame = av.AudioFrame.from_ndarray(samples.reshape(1, -1), format="s16", layout="mono")
            a_frame.sample_rate = 48000
            a_frame.pts = i * (48000 // fps)
            a_frame.time_base = av.time_base and __import__("fractions").Fraction(1, 48000)
            for packet in a_stream.encode(a_frame):
                container.mux(packet)

        for packet in v_stream.encode():
            container.mux(packet)
        for packet in a_stream.encode():
            container.mux(packet)

    with av.open(CLIP) as c:
        print("webm streams:", [(s.type, s.codec_context.name) for s in c.streams])
    print("webm size:", os.path.getsize(CLIP))

    # The whole point: does OpenCV decode it out of the box?
    from backend_app.services.ai_bridge import _opencv_can_read
    print("OpenCV decodes webm natively:", _opencv_can_read(CLIP))


async def main() -> int:
    import httpx
    from backend_app.main import app

    build_browser_style_webm()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://sim", timeout=1800) as c:
        sid = (await c.post("/api/interviews/start", json={
            "interview_type": "behavioral",
            "job_role": "Electrical Engineer",
            "persona": "friendly",
        })).json()["id"]
        print("session:", sid)

        # --- exactly what InterviewSession.jsx sends -----------------------------
        with open(CLIP, "rb") as handle:
            up = await c.post(
                f"/api/interviews/{sid}/upload-video",
                files={"video": ("answer_0.webm", handle, "video/webm")},
                params={"order_index": 0, "question_id": 0,
                        "question_text": QUESTION, "duration": 6},
            )
        print("upload:", up.status_code, up.json())

        # Also verify the alias field name is accepted.
        with open(CLIP, "rb") as handle:
            alias = await c.post(
                f"/api/interviews/{sid}/upload-video",
                files={"file": ("answer_1.webm", handle, "video/webm")},
                params={"order_index": 1, "question_id": 1, "duration": 6},
            )
        print("upload via 'file' alias:", alias.status_code)

        # A spoken answer so the content stage has something real to score.
        await c.post(f"/api/interviews/{sid}/answers", json={
            "session_id": sid, "question_id": 0, "order_index": 0,
            "question_text": QUESTION,
            "transcription": ("Um, so basically I led a cross-functional team of six "
                              "engineers for three weeks. We shipped the recommendation "
                              "engine and conversion rose twelve percent, our best result "
                              "that quarter."),
            "duration": 6,
        })

        analysis = (await c.post(f"/api/analysis/analyze", json={"session_id": sid})).json()
        diag = (await c.get(f"/api/analysis/diagnose/{sid}")).json()
        report = (await c.get(f"/api/reports/{sid}")).json()

    print("\n=========== DIAGNOSE ===========")
    print("healthy:", diag["healthy"], "| problems:", diag["problems"])
    for a in diag["answers"]:
        print(" ", {k: a[k] for k in ("answer_id", "file_exists", "opencv_can_decode",
                                      "has_audio_track", "eye_contact_score",
                                      "head_pose_forward_ratio", "vision_warning")})

    print("\n=========== ANALYSIS ===========")
    for k in ("overall_score", "grade", "eye_contact_score", "posture_score",
              "head_pose_forward_ratio", "vision_warning", "speaking_pace",
              "filler_word_count", "total_words", "content_quality_score",
              "star_rating", "answer_count"):
        print(f"  {k:24s} = {analysis.get(k)}")
    for a in analysis.get("answers", []):
        print(f"  answer {a['id']}: eye={a['eye_contact_score']} head={a['head_pose_forward_ratio']} "
              f"content={a['content_quality_score']} stars={a['star_rating']} "
              f"dur={a['duration_seconds']} status={a['analysis_status']} err={a['analysis_error']}")
    print("\n  report strengths:", report.get("strengths"))
    print("  report eye_contact_score:", report.get("eye_contact_score"))
    print("\nSIM_SESSION_ID =", sid)
    return 0


raise SystemExit(asyncio.run(main()))